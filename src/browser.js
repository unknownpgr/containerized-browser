'use strict';
// Private browser engine. The gateway selects one isolation mode per deployment.
const net = require('node:net');
const path = require('node:path');
const crypto = require('node:crypto');
const { once } = require('node:events');
const { createActions } = require('./lib/actions');
const { createInput } = require('./lib/input');
const { relay } = require('./lib/egress');
const { listen, error, fail } = require('./lib/http');
const http = require('http');
const fs = require('fs');
const readline = require('readline');
const { spawn, execFile } = require('child_process');
const { WebSocket, WebSocketServer } = require('ws');
const pw = require('patchright-core'); // Playwright's API, minus its automation tells
const CHROME_BIN = process.env.CHROME_BIN || '/usr/bin/google-chrome';
const CHROME_HOST = '127.0.0.1';
const landlock = process.env.BROWSER_ISOLATION === 'landlock';
const profile = process.env.PROFILE + '/profile';
const CHROME_PORT = Number(process.env.CHROME_PORT || 9222);
const CHROME_BASE = `http://${CHROME_HOST}:${CHROME_PORT}`;
const WIDTH = Number(process.env.VIEW_WIDTH || 1920);
const HEIGHT = Number(process.env.VIEW_HEIGHT || 1080);
const QUALITY = Number(process.env.VIEW_QUALITY || 60);
const DISPLAY = process.env.DISPLAY; // the Xvfb screen Chrome runs on
// Height of the strip at the bottom of the screen that the browser window leaves
// free, as a desktop taskbar would.
const TASKBAR = 40;
const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Xvfb -terminate exits when its last client disconnects. Hold one authenticated
// connection across the short-lived xprop client and Chrome startup. The engine
// closing its descriptors then releases the display without a process signal.
async function holdDisplay(socket, protocol, cookie) {
  const client = net.connect(socket);
  // X11 little-endian setup request, protocol 11.0, padded to four bytes.
  const header = Buffer.from([108, 0, 11, 0, 0, 0, protocol.length, 0, cookie.length, 0, 0, 0]);
  client.write(Buffer.concat([header, protocol, Buffer.alloc((4 - protocol.length % 4) % 4), cookie]));
  const [reply] = await once(client, 'data');
  if (reply[0] !== 1) throw Error('X display authorization failed');
  client.on('error', () => client.destroy());
}

async function startDisplay() {
  const socket = '/tmp/.X11-unix/X' + DISPLAY.slice(1);
  // after `docker restart` the previous server's lock and socket are still here
  for (const f of [`/tmp/.X${DISPLAY.slice(1)}-lock`, socket]) fs.rmSync(f, { force: true });
  const args = [DISPLAY, '-screen', '0', `${WIDTH}x${HEIGHT}x24`, '-nolisten', 'tcp',
    landlock ? '-terminate' : '-noreset'];
  const protocol = Buffer.from('MIT-MAGIC-COOKIE-1');
  let cookie;
  if (landlock) {
    // X11 FamilyWild entry with a token-private MIT-MAGIC-COOKIE-1 secret.
    fs.mkdirSync(process.env.HOME + '/desktop', { mode: 0o700 });
    process.env.XAUTHORITY = process.env.HOME + '/desktop/.Xauthority';
    const field = bytes => Buffer.concat([Buffer.from([0, bytes.length]), bytes]);
    cookie = crypto.randomBytes(16);
    fs.writeFileSync(process.env.XAUTHORITY, Buffer.concat([
      Buffer.from([255, 255]), field(Buffer.alloc(0)), field(Buffer.from(DISPLAY.slice(1))),
      field(protocol), field(cookie)
    ]), { mode: 0o600 });
    args.push('-auth', process.env.XAUTHORITY);
  }
  log('launching Xvfb:', args.join(' '));
  const proc = spawn('Xvfb', args, { stdio: ['ignore', 'inherit', 'inherit'] });
  proc.on('exit', (code) => {
    log(`Xvfb exited (${code}) — shutting down hub`);
    process.exit(code ?? 1);
  });
  for (let i = 0; !fs.existsSync(socket); i++) {
    if (i === 100) throw new Error('Xvfb did not come up on ' + DISPLAY);
    await sleep(100);
  }
  // Every real desktop has a taskbar or panel, so screen.availHeight is less
  // than screen.height. Reserve one, the way a window manager announces it.
  const workArea = `0, 0, ${WIDTH}, ${HEIGHT - TASKBAR}`;
  // The socket can exist briefly before the X server accepts connections.
  for (let attempt = 0; attempt < 20; attempt++) {
    if (cookie) {
      try { await holdDisplay(socket, protocol, cookie); cookie = null; }
      catch (e) {
        if (!['ECONNREFUSED', 'ENOENT'].includes(e.code)) throw e;
        await sleep(100);
        continue;
      }
    }
    const ready = await new Promise(resolve => execFile('xprop',
      ['-display', DISPLAY, '-root', '-f', '_NET_WORKAREA', '32c', '-set', '_NET_WORKAREA', workArea],
      { timeout: 1000 }, e => resolve(!e)));
    if (ready) return;
    await sleep(100);
  }
  throw Error('Display unavailable');
}

function launchChrome(proxyPort) {
  if (landlock) {
    fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
  }
  const args = [
    // one maximized window: the whole screen above the taskbar
    '--window-position=0,0',
    `--window-size=${WIDTH},${HEIGHT - TASKBAR}`,
    // no first-run, default-browser, keyring or "restore pages?" prompts
    '--no-first-run',
    '--no-default-browser-check',
    '--password-store=basic',
    '--hide-crash-restore-bubble',
    // WebGL on Mesa's software renderer (llvmpipe), like a desktop without
    // a GPU driver. Chrome blocklists it, and no WebGL at all is a bot tell.
    '--ignore-gpu-blocklist',

    '--proxy-server=http://127.0.0.1:' + proxyPort,
    '--proxy-bypass-list=<-loopback>',
    '--disable-dev-shm-usage',
    // tabs the agent drives or a viewer watches keep running at full speed,
    // even when they are behind another tab or window
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    `--remote-debugging-address=${CHROME_HOST}`,
    `--remote-debugging-port=${CHROME_PORT}`,
    '--user-data-dir=' + profile,
    '--disk-cache-size=33554432',
    'about:blank',
  ];
  log('launching desktop Chrome');
  const env = { ...process.env, DISPLAY };
  if (landlock) {
    args.unshift('chrome', String(proxyPort));
    env.HOME = env.TMPDIR = process.env.HOME + '/desktop';
    env.PROFILE = profile;
    delete env.GENERATION;
  }
  const proc = spawn(landlock ? '/app/guard' : CHROME_BIN, args, { env, stdio: ['ignore', 'inherit', 'pipe'] });
  // A container has no D-Bus, and headful Chrome logs an ERROR line for every
  // failed attempt to reach it. Drop those; pass everything else through.
  readline.createInterface({ input: proc.stderr }).on('line', (line) => {
    if (!/:ERROR:dbus\//.test(line)) process.stderr.write(line + '\n');
  });
  proc.on('exit', (code) => {
    log(`chrome exited (${code}) — shutting down hub`);
    process.exit(code ?? 1);
  });
  return proc;
}

async function waitForChrome() {
  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch(`${CHROME_BASE}/json/version`);
      if (r.ok) return r.json();
    } catch (_) {}
    await sleep(500);
  }
  throw new Error('Chrome did not become ready on ' + CHROME_BASE);
}

// --- minimal CDP client (raw WebSocket) ------------------------------------

class CDP {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 });
    this._id = 0;
    this._pending = new Map();
    this._handlers = [];
    this.ready = new Promise((resolve, reject) => {
      this.ws.once('open', resolve);
      this.ws.once('error', reject);
    });
    this.ws.on('message', (buf) => {
      let msg;
      try { msg = JSON.parse(buf.toString()); } catch { return; }
      if (msg.id && this._pending.has(msg.id)) {
        const { resolve, reject } = this._pending.get(msg.id);
        this._pending.delete(msg.id);
        msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
      } else {
        for (const h of this._handlers) h(msg);
      }
    });
  }
  send(method, params = {}, sessionId) {
    const id = ++this._id;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this._pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(payload));
    });
  }
  on(fn) { this._handlers.push(fn); }
}

// --- 3. screencast: one CDP client, every tab, frames routed per viewer -----
//
// The hub tracks EVERY page target (tab), not just the newest. Each viewer picks
// what it watches — `follow` (whatever tab the agent's `page` is; the default),
// specific tab ids, or `all` (grid) — and the hub screencasts exactly the union of
// what viewers watch, so tabs nobody is looking at cost nothing.
//
// Chrome only emits screencast frames when a page repaints, so a viewer joining a
// static page used to see nothing. Now a tab that starts streaming gets Chrome's
// initial frame (with a captureScreenshot fallback), and a tab that is already
// streaming hands its cached last frame to anyone who starts watching it.
//
// /stream wire format — JSON text messages:
//   hub -> viewer : { type: 'tabs', agent: <id|null>, tabs: [{ id, title, url }] }
//                   { type: 'frame', id, data: <base64 jpeg> }
//                   { type: 'input', prompt: <field details|null> }
//   viewer -> hub : { type: 'watch', follow: true } | { type: 'watch', all: true }
//                   | { type: 'watch', ids: [id, ...] }

const tabs = new Map();    // targetId -> { id, title, url, sessionId, streaming, lastFrame }
const viewers = new Map(); // ws -> { watch: {follow}|{all}|{ids}, shown: Set<targetId> }
let agentTab = null;       // targetId of the controller's current `page`
let castCdp = null;        // the screencaster's CDP client

const isLive = (t) => !!(t && t.sessionId); // attached and ready to screencast

function sendJson(ws, msg) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

const frameMsg = (id, data) => JSON.stringify({ type: 'frame', id, data });

function sendFrame(ws, msg) {
  // drop frames for a viewer that can't keep up rather than buffer without bound
  if (ws.readyState === WebSocket.OPEN && ws.bufferedAmount < 8 * 1024 * 1024) ws.send(msg);
}

function tabsMessage() {
  const list = [...tabs.values()].filter(isLive).map(({ id, title, url }) => ({ id, title, url }));
  return { type: 'tabs', agent: agentTab, tabs: list };
}

function broadcastTabs() {
  const msg = tabsMessage();
  for (const ws of viewers.keys()) sendJson(ws, msg);
}

function watchedIds(v) {
  const live = [...tabs.values()].filter(isLive).map((t) => t.id);
  if (v.watch.all) return new Set(live);
  if (v.watch.ids) return new Set(v.watch.ids.filter((id) => isLive(tabs.get(id))));
  // follow: the agent's tab; until the controller has reported one, the newest tab
  const id = agentTab ?? live[live.length - 1];
  return new Set(isLive(tabs.get(id)) ? [id] : []);
}

// Recompute what every viewer sees, give each newly watched tab's cached frame
// immediately, then start/stop per-tab screencasts so exactly the watched tabs stream.
function refreshViewers() {
  const needed = new Set();
  for (const [ws, v] of viewers) {
    const next = watchedIds(v);
    for (const id of next) {
      needed.add(id);
      const t = tabs.get(id);
      if (!v.shown.has(id) && t.lastFrame) sendFrame(ws, frameMsg(id, t.lastFrame));
    }
    v.shown = next;
  }
  for (const t of tabs.values()) {
    if (!isLive(t)) continue;
    if (needed.has(t.id) && !t.streaming) startCast(t);
    else if (!needed.has(t.id) && t.streaming) stopCast(t);
  }
}

function onFrame(t, data) {
  t.lastFrame = data;
  const msg = frameMsg(t.id, data); // serialize once, not per viewer
  for (const [ws, v] of viewers) if (v.shown.has(t.id)) sendFrame(ws, msg);
}

async function startCast(t) {
  t.streaming = true;
  try {
    await castCdp.send('Page.startScreencast',
      { format: 'jpeg', quality: QUALITY, maxWidth: WIDTH, maxHeight: HEIGHT, everyNthFrame: 1 },
      t.sessionId);
  } catch (e) {
    t.streaming = false;
    log('screencast start failed:', e.message);
    return;
  }
  // Chrome normally emits one frame right away even for a static page; if it
  // doesn't (e.g. mid-navigation), grab one so the viewer is never left blank.
  setTimeout(async () => {
    if (!t.streaming || t.lastFrame || tabs.get(t.id) !== t) return;
    try {
      const { data } = await castCdp.send('Page.captureScreenshot',
        { format: 'jpeg', quality: QUALITY }, t.sessionId);
      if (t.streaming && !t.lastFrame) onFrame(t, data);
    } catch (_) {}
  }, 1000);
}

function stopCast(t) {
  t.streaming = false;
  t.lastFrame = null; // would go stale while not streaming
  castCdp.send('Page.stopScreencast', {}, t.sessionId).catch(() => {});
}

function setAgentTab(id) {
  if (id === agentTab) return;
  agentTab = id;
  broadcastTabs(); // before any frame of the new tab, so follow-mode viewers relabel first
  refreshViewers();
}

async function startScreencaster() {
  const ver = await fetch(`${CHROME_BASE}/json/version`).then((r) => r.json());
  const cdp = (castCdp = new CDP(ver.webSocketDebuggerUrl));
  await cdp.ready;

  const isTab = (info) => info.type === 'page' && visible(info.url) && info.subtype !== 'prerender';

  // -> true if a live tab's title/url changed (i.e. viewers need a new tab list)
  function updateInfo(info) {
    const t = tabs.get(info.targetId);
    if (!t || (t.title === info.title && t.url === info.url)) return false;
    t.title = info.title;
    t.url = info.url;
    return isLive(t);
  }

  async function attach(info) {
    if (tabs.has(info.targetId)) return;
    const t = { id: info.targetId, title: info.title, url: info.url,
      sessionId: null, streaming: false, lastFrame: null };
    tabs.set(t.id, t); // not live until attached; title/url updates still land on it
    try {
      const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: t.id, flatten: true });
      await cdp.send('Page.enable', {}, sessionId);
      if (tabs.get(t.id) !== t) return; // closed while we were attaching
      t.sessionId = sessionId;
      broadcastTabs();
      refreshViewers();
    } catch (e) {
      if (tabs.get(t.id) === t) tabs.delete(t.id);
      log('attach failed:', e.message);
    }
  }

  cdp.on((msg) => {
    const p = msg.params || {};
    if (msg.method === 'Page.screencastFrame') {
      // MUST ack or Chrome stops sending frames
      cdp.send('Page.screencastFrameAck', { sessionId: p.sessionId }, msg.sessionId).catch(() => {});
      for (const t of tabs.values()) {
        if (t.sessionId === msg.sessionId) { if (t.streaming) onFrame(t, p.data); break; }
      }
    } else if (msg.method === 'Target.targetCreated' && isTab(p.targetInfo)) {
      attach(p.targetInfo);
    } else if (msg.method === 'Target.targetInfoChanged') {
      if (updateInfo(p.targetInfo)) broadcastTabs();
    } else if (msg.method === 'Target.targetDestroyed') {
      const t = tabs.get(p.targetId);
      if (t) {
        tabs.delete(p.targetId);
        t.streaming = false;
        if (isLive(t)) { broadcastTabs(); refreshViewers(); }
      }
    }
  });

  // discovery reports every existing tab as targetCreated, then keeps us posted
  await cdp.send('Target.setDiscoverTargets', { discover: true });

  // ...except about <title> changes, which Chrome doesn't announce. Poll for
  // them, but only while someone is looking at the tab strip.
  setInterval(async () => {
    if (!viewers.size) return;
    try {
      const { targetInfos } = await cdp.send('Target.getTargets');
      let changed = false;
      for (const info of targetInfos) changed = updateInfo(info) || changed;
      if (changed) broadcastTabs();
    } catch (_) {}
  }, 1000);
  log('screencaster ready');
}

// --- 2b. controller: drive the page via Patchright -------
let pwBrowser = null;
let currentPage = null;
function visible(url) { return !url || /^(about:blank|https?:|blob:)/.test(url); }
function allPages() {
  return pwBrowser ? pwBrowser.contexts().flatMap((c) => c.pages()).filter(p => visible(p.url())) : [];
}

// Map a Playwright Page to its CDP targetId, so the viewer can mark (and follow)
// the tab the agent is driving.
const targetIds = new WeakMap();
async function targetIdOf(page) {
  if (!targetIds.has(page)) {
    const s = await page.context().newCDPSession(page);
    try {
      targetIds.set(page, (await s.send('Target.getTargetInfo')).targetInfo.targetId);
    } finally {
      s.detach().catch(() => {});
    }
  }
  return targetIds.get(page);
}

// Publish which tab `page` currently is. Never throws; fire-and-forget is fine.
async function syncAgentTab() {
  const p = currentPage;
  let id = null;
  if (p && !p.isClosed()) {
    try { id = await targetIdOf(p); } catch (_) { return; }
  }
  if (p === currentPage) setAgentTab(id); // a newer sync owns it otherwise
}

function wireContext(ctx) {
  ctx.setDefaultTimeout(10000);
  ctx.on('response', actions.observe);
  ctx.on('page', (p) => {
    if (!visible(p.url())) return;
    if (allPages().length > 12) { p.close().catch(() => {}); return; }
    currentPage = p;
    syncAgentTab();
    p.on('close', () => {
      if (currentPage === p) currentPage = allPages().slice(-1)[0] || null;
      syncAgentTab();
    });
  });
}

async function startController() {
  pwBrowser = await pw.chromium.connectOverCDP(CHROME_BASE);
  pwBrowser.contexts().forEach(wireContext);
  const ctx = pwBrowser.contexts()[0] || (await pwBrowser.newContext());
  currentPage = allPages()[0] || (await ctx.newPage());
  await syncAgentTab();
  log('controller ready (playwright attached over CDP)');
}

async function getPage() {
  if (!currentPage || currentPage.isClosed() || !visible(currentPage.url())) {
    currentPage = allPages().slice(-1)[0] || null;
    if (!currentPage) {
      const ctx = pwBrowser.contexts()[0] || (await pwBrowser.newContext());
      currentPage = await ctx.newPage();
    }
  }
  return currentPage;
}

const streamWss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
streamWss.on('connection', (ws) => {
  viewers.set(ws, { watch: { follow: true }, shown: new Set() });
  process.send({ watching: viewers.size });
  log(`viewer connected (${viewers.size} total)`);
  sendJson(ws, tabsMessage());
  const prompt = input.prompt();
  if (prompt) sendJson(ws, { type: 'input', prompt });
  refreshViewers(); // a newcomer gets the current frame now, not on the next repaint
  ws.on('message', (buf) => {
    let m;
    try { m = JSON.parse(buf.toString()); } catch { return; }
    const v = viewers.get(ws);
    if (!v || !m || m.type !== 'watch') return;
    v.watch = m.all ? { all: true }
      : Array.isArray(m.ids) ? { ids: m.ids.map(String) }
      : { follow: true };
    refreshViewers();
  });
  ws.on('close', () => {
    viewers.delete(ws);
    refreshViewers(); // stop screencasting tabs nobody watches any more
    process.send({ watching: viewers.size });
    log(`viewer left (${viewers.size} total)`);
  });
  ws.on('error', () => {});
});

const input = createInput({
  getPage, idOf: targetIdOf, viewPath: '/view/' + path.basename(process.env.PROFILE),
  notify(prompt) {
    process.send({ inputPending: !!prompt });
    for (const ws of viewers.keys()) sendJson(ws, { type: 'input', prompt });
  }
});
const actions = createActions({
  input, getPage, pages: allPages, idOf: targetIdOf, choose: p => { currentPage = p; syncAgentTab(); }
});
const authorized = req => req.headers['x-generation'] === process.env.GENERATION;
let busy = false, closing = false, closeRequested = false;
const server = http.createServer(async (req, res) => {
  let timeout;
  try {
    if (!authorized(req) || closing) fail(403, 'Inactive browser');
    if (busy) fail(409, 'Browser busy');
    busy = true;
    process.send({ busy: true });
    // A timed out action may still be running in Chrome. Retire this engine.
    timeout = setTimeout(() => {
      if (!landlock) process.exit(1);
      process.send({ timedOut: true });
      process.emit('SIGTERM');
    }, 35000);
    await actions.handle(req, res);
  } catch (e) { error(res, e); }
  finally {
    if (timeout) {
      clearTimeout(timeout);
      busy = false;
      process.send({ busy: false });
      syncAgentTab();
    }
  }
});
server.on('upgrade', (req, socket, head) => {
  if (!authorized(req) || closing || req.url !== '/stream') return socket.destroy();
  streamWss.handleUpgrade(req, socket, head, ws => streamWss.emit('connection', ws, req));
});

process.on('message', m => {
  if (m.erase && !landlock) process.exit(0); // PID namespace teardown.
  if (m.stop) process.emit('SIGTERM');
});
function closeChrome() {
  if (closeRequested) return;
  closeRequested = true;
  castCdp.ready.then(() => castCdp.send('Browser.close')).catch(() => process.exit(1));
}
process.once('SIGTERM', () => {
  closing = true;
  server.close();
  // Revocation can race first launch. Finish connecting before asking Chrome
  // to exit, even when the runtime prohibits signaling child processes.
  if (castCdp) closeChrome();
});

let stage = 'display';
(async () => {
  const local = net.createServer(client => relay(client, net.connect(process.env.HOME + '/egress.sock')));
  local.listen(landlock ? 0 : 9070, '127.0.0.1');
  await once(local, 'listening');
  await startDisplay();
  if (closing) return process.exit(0);
  stage = 'chrome';
  launchChrome(local.address().port);
  await waitForChrome();
  stage = 'controller';
  await startScreencaster();
  if (closing) return closeChrome();
  await startController();
  if (closing) return;
  stage = 'socket';
  await listen(server, process.env.HOME + '/browser.sock');
  process.send({ ready: true });
})().catch(() => process.send({ failed: stage }, () => process.exit(1)));
