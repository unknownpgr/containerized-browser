'use strict';
// Public gateway. Never forward a client's headers, path, or socket to a worker.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { WebSocket, WebSocketServer } = require('ws');
const browsers = require('./lib/browsers');
const { MAX_FILE, FILE_PATH, validate } = require('./lib/actions');
const { validateReply } = require('./lib/input');
const { read, parse, fail, json, error } = require('./lib/http');

const VERSION = process.env.CB_VERSION || 'dev';
const password = process.env.AUTH_PASSWORD;
const management = process.env.MANAGEMENT_KEY;
const origin = process.env.PUBLIC_ORIGIN;
if (!password || password.length < 12) throw Error('Set AUTH_PASSWORD (12+ characters)');
if (management && (management.length < 32 || /\s/.test(management) || management === password))
  throw Error('Use a distinct MANAGEMENT_KEY (at least 32 characters without whitespace)');
if (origin && (new URL(origin).origin !== origin || !origin.startsWith('https://')))
  throw Error('PUBLIC_ORIGIN must be an HTTPS origin without a trailing slash');

const sessions = new Map(), viewers = new Map(), counters = new Map();
const cookieName = origin ? '__Host-cb' : 'cb_session';
const ttl = 8 * 60 * 60;
const guide = fs.readFileSync(path.join(__dirname, '..', 'GUIDE.md'));
const pages = Object.fromEntries(['login', 'index', 'view'].map(name => [
  name, fs.readFileSync(path.join(__dirname, 'public', name + '.html'))
]));
function equal(value, expected) {
  return !!expected && !!value && Buffer.byteLength(value) === Buffer.byteLength(expected) &&
    crypto.timingSafeEqual(Buffer.from(value), Buffer.from(expected));
}
function limit(key, max) {
  const minute = Math.floor(Date.now() / 60000);
  const prev = counters.get(key);
  const n = prev?.minute === minute ? prev.n + 1 : 1;
  if (n > max || counters.size > 5000) fail(429, 'Rate limit exceeded');
  counters.set(key, { minute, n });
}
function matchesOrigin(req) {
  const host = req.headers.host;
  if (origin ? host !== new URL(origin).host : !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host)) return false;
  return !req.headers.origin || req.headers.origin === (origin || 'http://' + host);
}
function cookie(sid, age) {
  return cookieName + '=' + sid + '; HttpOnly; SameSite=Strict; Path=/; Max-Age=' + age + (origin ? '; Secure' : '');
}
function user(req) {
  if (req.headers.authorization) return;
  const part = req.headers.cookie?.split(/;\s*/).find(s => s.startsWith(cookieName + '='));
  const sid = part?.slice(cookieName.length + 1);
  if (sessions.get(sid) > Date.now()) return sid;
}
function disconnect(test) {
  for (const [ws, viewer] of viewers) if (test(viewer)) ws.terminate();
}
setInterval(() => {
  for (const [key, v] of counters) if (v.minute < Math.floor(Date.now() / 60000)) counters.delete(key);
  for (const [s, until] of sessions) if (until <= Date.now()) sessions.delete(s);
  disconnect(v => !sessions.has(v.sid));
}, 10000);

function html(res, name, status = 200) {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' });
  res.end(pages[name]);
}

async function handle(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'none'; img-src data:; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  // CLI clients may reach the ClusterIP by its service DNS name. Browsers
  // and cookie-authenticated requests must stay on the configured origin.
  const internal = !req.headers.origin && !req.headers.cookie &&
    (req.headers.authorization || req.url === '/guide');
  if (!internal && !matchesOrigin(req)) fail(403, 'Untrusted host or origin');
  const path = req.url, route = req.method + ' ' + path;
  const sid = user(req);
  const bearer = /^Bearer ([^\s]+)$/i.exec(req.headers.authorization || '')?.[1];
  const manager = equal(bearer, management);
  const agent = manager ? null : browsers.authenticate(bearer || '');
  if (route === 'GET /guide') {
    res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8' });
    return res.end(guide);
  }
  if (route === 'POST /login') {
    if (req.headers.authorization) fail(403, 'Password sign-in only');
    limit('login:' + req.socket.remoteAddress, 15);
    const pw = new URLSearchParams(String(await read(req, 4096))).get('password');
    if (!equal(pw, password)) fail(401, 'Wrong password');
    if (sessions.size >= 256) fail(429, 'Too many sessions');
    const session = crypto.randomBytes(32).toString('base64url');
    sessions.set(session, Date.now() + ttl * 1000);
    res.writeHead(204, { 'Set-Cookie': cookie(session, ttl) }).end();
    return;
  }
  if (route === 'POST /logout' && sid) {
    sessions.delete(sid);
    disconnect(v => v.sid === sid);
    res.writeHead(204, { 'Set-Cookie': cookie('', 0) }).end();
    return;
  }
  if (route === 'GET /login') return sid ? res.writeHead(303, { location: '/' }).end() : html(res, 'login');
  if (route === 'GET /' || /^GET \/view\/[a-f0-9]{32}$/.test(route)) {
    if (!sid) return html(res, 'login', 401);
    if (path === '/') return html(res, 'index');
    if (!browsers.active(browsers.records.get(path.slice(6)))) fail(404, 'Unknown browser');
    return html(res, 'view');
  }
  if (route === 'GET /version' && (sid || manager || agent)) return json(res, 200, { version: VERSION });
  const input = /^POST \/view\/([a-f0-9]{32})\/input$/.exec(route);
  if (input) {
    // Only the signed-in, same-origin viewer can answer. Never proxy a
    // viewer-supplied selector, action or path to the browser.
    if (!sid) fail(agent || manager ? 403 : 401, 'Dashboard sign-in required');
    if (!req.headers.origin || req.headers['content-type'] !== 'application/json')
      fail(403, 'Same-origin JSON required');
    limit('input:' + sid, 60);
    const record = browsers.records.get(input[1]);
    if (!browsers.active(record)) fail(404, 'Unknown browser');
    const data = await read(req);
    validateReply(parse(data));
    if (!user(req)) fail(401, 'Session expired');
    const result = await browsers.browserCall(record, 'POST', '/input', data);
    return json(res, result.status, parse(result.bytes));
  }
  const match = /^\/management\/tokens(?:\/([a-f0-9]{32})(\/reset)?)?$/.exec(path);
  if (match) {
    if (!manager && !sid) fail(agent ? 403 : 401, 'Management credentials required');
    limit('management', 240);
    const [, id, reset] = match;
    if (!id) {
      if (req.method === 'GET') return json(res, 200, {
        capacity: browsers.count, concurrent: browsers.parallel, tokens: await Promise.all([...browsers.records.values()].map(browsers.describe))
      });
      if (req.method === 'POST') {
        const created = await browsers.create(parse(await read(req, 2048)));
        res.setHeader('Location', '/management/tokens/' + created.id);
        return json(res, 201, created);
      }
    } else {
      const record = browsers.records.get(id);
      if (!record) fail(404, 'Unknown token');
      if (!reset && req.method === 'GET') return json(res, 200, await browsers.describe(record));
      if (reset ? req.method === 'POST' : req.method === 'DELETE') {
        await browsers.change(record, reset ? 'reset' : 'delete', r => disconnect(v => v.record === r));
        return res.writeHead(204).end();
      }
    }
    fail(405, 'Unsupported management operation');
  }

  if (!['POST /actions','GET /session','POST /session/reset','POST /files'].includes(route) &&
      !(FILE_PATH.test(path) && ['GET','DELETE'].includes(req.method))) {
    if (path === '/version') fail(401, 'Authentication required');
    fail(404, 'Not found');
  }
  if (!agent) fail(sid || manager ? 403 : 401, 'Agent Bearer token required');
  limit(agent.id, 120);
  let data, filename;
  if (route === 'POST /actions') {
    data = await read(req);
    const batch = parse(data);
    validate(Array.isArray(batch) ? batch : [batch], agent.evaluate);
  } else if (route === 'POST /files') {
    filename = req.headers['x-file-name'] || 'upload.bin';
    if (!/^[\w.-]{1,120}$/.test(filename) || /^\.+$/.test(filename)) fail(400, 'Invalid file name');
    if (uploads.has(agent.id) || uploads.size >= 8) fail(429, 'Upload capacity reached');
    uploads.add(agent.id);
    try { data = await read(req, MAX_FILE); } finally { uploads.delete(agent.id); }
  }
  if (!browsers.active(agent)) fail(403, 'Inactive token');
  const result = await browsers.browserCall(agent, req.method, path, data, filename);
  if (result.type === 'application/json') res.setHeader('Content-Type', result.type);
  else {
    res.setHeader('Content-Disposition', 'attachment');
    res.setHeader('Content-Type', ['image/png','application/pdf'].includes(result.type) ? result.type : 'application/octet-stream');
  }
  res.writeHead(result.status).end(result.bytes);
}

const uploads = new Set();
const server = http.createServer({ requestTimeout: 15000, headersTimeout: 10000 }, (req, res) => {
  handle(req, res).catch(e => error(res, e));
});
server.maxConnections = 256;
const wss = new WebSocketServer({ noServer: true, maxPayload: 4096, perMessageDeflate: false });
server.on('upgrade', async (req, socket, head) => {
  socket.on('error', () => socket.destroy());
  const sid = user(req);
  const id = /^\/stream\/([a-f0-9]{32})$/.exec(req.url)?.[1];
  const record = browsers.records.get(id);
  if (!sid || !matchesOrigin(req) || !req.headers.origin || !browsers.active(record) || viewers.size >= 16)
    return socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
  try {
    await browsers.start(record);
    if (!sessions.has(sid) || socket.destroyed || !browsers.active(record)) return socket.destroy();
    wss.handleUpgrade(req, socket, head, ws => {
      const upstream = new WebSocket('ws+unix://' + browsers.socketPath(record) + ':/stream', {
        headers: { 'x-generation': record.generation }, maxPayload: 8 * 1024 * 1024, handshakeTimeout: 5000
      });
      viewers.set(ws, { sid, record });
      let watch;
      const send = () => { if (watch && upstream.readyState === WebSocket.OPEN) upstream.send(watch); };
      upstream.on('open', send);
      ws.on('message', data => { watch = data.toString(); send(); });
      upstream.on('message', data => {
        if (ws.readyState === WebSocket.OPEN && ws.bufferedAmount < 8 * 1024 * 1024)
          ws.send(data, { binary: false });
      });
      ws.on('error', () => ws.terminate());
      upstream.on('error', () => upstream.terminate());
      ws.on('close', () => { viewers.delete(ws); upstream.terminate(); });
      upstream.on('close', () => ws.terminate());
    });
  } catch { socket.destroy(); }
});
browsers.init().then(() => server.listen(8080, () => console.log('VERSION=' + VERSION)));
process.once('SIGTERM', () => {
  server.close();
  disconnect(() => true);
  browsers.shutdown().finally(() => process.exit(0));
});
