'use strict';
const fs = require('node:fs');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { proxy } = require('./egress');
const { fail, read } = require('./http');
const { MAX_FILE } = require('./actions');

const count = Number(process.env.MAX_TOKENS || 100);
const parallel = Number(process.env.MAX_BROWSERS || 3);
const idle = Number(process.env.IDLE_SECONDS || 900);
if (![count, parallel, idle].every(n => Number.isSafeInteger(n) && n > 0) ||
    count > 10000 || parallel > 100 || idle > 86400) throw Error('Invalid capacity or idle timeout');
const engines = new Map();
const mode = process.env.BROWSER_ISOLATION || 'namespace';
if (!['namespace', 'landlock'].includes(mode)) throw Error('Invalid BROWSER_ISOLATION');
const landlock = mode === 'landlock';
const launcher = landlock ? '/app/guard' : 'unshare';
const namespace = ['-cnipf', '--keep-caps', '--kill-child', '/app/loopback'];
const persistent = r => '/state/' + r.id;
const temp = r => '/tmp/cb/' + r.id;
const remove = path => fs.rmSync(path, { recursive: true, force: true });
let shuttingDown = false;
const registry = '/state/tokens.json';
const records = new Map();
const id = () => crypto.randomBytes(16).toString('hex');
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const socketPath = record => temp(record) + '/browser.sock';
const busy = new Set(), inflight = new Map(), transitions = new Set();

function persist() {
  fs.writeFileSync(registry + '.new', JSON.stringify([...records.values()]), { mode: 0o600, flush: true });
  fs.renameSync(registry + '.new', registry);
  const dir = fs.openSync('/state', 'r');
  try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
}

function request(record, method, path, body, filename) {
  const headers = { 'x-generation': record.generation };
  if (record.evaluate) headers['x-evaluate'] = 'yes';
  if (filename) headers['x-file-name'] = filename;
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: socketPath(record), path, method, headers, agent: false },
      async res => {
        try {
          const bytes = await read(res, MAX_FILE + 1024);
          resolve({ status: res.statusCode, bytes, type: res.headers['content-type'] });
        } catch (e) { reject(e); }
      });
    req.on('error', reject);
    req.setTimeout(40000, () => req.destroy(Error('Worker timeout')));
    inflight.set(record, req);
    req.on('close', () => { if (inflight.get(record) === req) inflight.delete(record); });
    req.end(body);
  });
}

function active(record) {
  return record && records.get(record.id) === record && !record.pending;
}

async function stop(record, erase) {
  const engine = engines.get(record.id);
  if (engine) {
    if (!engine.stopping) {
      engine.stopping = true;
      engine.egress.close();
      const timeout = setTimeout(engine.terminate, 6000);
      if (engine.child.connected) engine.child.send({ stop: true, erase }, () => {});
      await engine.done;
      clearTimeout(timeout);
    } else await engine.done;
  }
  remove(temp(record));
  if (erase) remove(persistent(record));
}

async function start(record) {
  if (shuttingDown || !active(record)) fail(403, 'Inactive token');
  const existing = engines.get(record.id);
  if (existing) {
    if (existing.stopping) fail(409, 'Browser stopping, retry shortly');
    existing.last = Date.now();
    return existing.ready;
  }
  if (engines.size >= parallel) fail(429, 'Concurrent browser limit reached');
  let display = 99;
  while ([...engines.values()].some(e => e.display === display)) display++;
  remove(temp(record));
  fs.mkdirSync(temp(record), { mode: 0o700 });
  fs.mkdirSync(persistent(record), { mode: 0o700, recursive: true });
  // Stale ownership symlinks refer to a previous pod after an unclean exit.
  for (const file of ['SingletonCookie','SingletonLock','SingletonSocket'])
    fs.rmSync(persistent(record) + '/profile/' + file, { force: true });
  // Whitelist the child environment. Login, API and deployment secrets stay in
  // the gateway. The selected launcher owns all descendants of this engine.
  const env = {
    BROWSER_ISOLATION: mode, PATH: process.env.PATH, HOME: temp(record), TMPDIR: temp(record),
    PROFILE: persistent(record), GENERATION: record.generation, DISPLAY: ':' + display,
    LANG: process.env.LANG || 'C.UTF-8', TZ: process.env.TZ || 'UTC',
    VIEW_WIDTH: process.env.VIEW_WIDTH, VIEW_HEIGHT: process.env.VIEW_HEIGHT,
    VIEW_QUALITY: process.env.VIEW_QUALITY
  };
  // Display numbers are reserved until the launcher has reaped every process.
  // In a shared network namespace the same reservation owns a loopback port.
  if (landlock) env.CHROME_PORT = String(9200 + display);
  const egress = proxy(temp(record) + '/egress.sock');
  const child = spawn(launcher, landlock ? ['run'] : namespace, { env, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  // Browser diagnostics may include URLs or other private data.
  child.stderr.resume();
  const engine = { child, egress, display, last: Date.now(), watching: 0, stopping: false };
  engines.set(record.id, engine);
  // Some runtime policies deny even signals between processes of the same UID.
  // Never report erasure or reuse a slot if descendants could still be alive.
  let watchdog;
  function requireExit() {
    if (!landlock || watchdog || engines.get(record.id) !== engine) return;
    watchdog = setTimeout(() => {
      console.error('Browser could not be stopped safely. Exiting for container cleanup.');
      process.exit(1);
    }, 6000);
  }
  engine.terminate = () => {
    if (engines.get(record.id) !== engine) return;
    requireExit();
    child.kill(landlock ? 'SIGTERM' : 'SIGKILL');
  };
  engine.done = new Promise(resolve => {
    function clean() {
      clearTimeout(watchdog);
      if (engines.get(record.id) === engine) {
        egress.close();
        engines.delete(record.id);
        try {
          remove(temp(record));
          remove('/tmp/.X' + display + '-lock');
          remove('/tmp/.X11-unix/X' + display);
        } catch { console.error('Temporary file cleanup failed'); }
      }
      resolve();
    }
    child.once('exit', clean);
    child.once('disconnect', requireExit);
    child.on('error', e => {
      if (!child.pid) clean();
      else if (e.syscall !== 'kill') engine.terminate();
      else requireExit();
    });
  });
  engine.ready = Promise.all([egress.ready, new Promise((resolve, reject) => {
    const timer = setTimeout(engine.terminate, 25000);
    child.on('message', m => {
      if (m.timedOut) requireExit();
      if (['display','chrome','controller','socket'].includes(m.failed)) console.error('Browser startup failed during', m.failed);
      if (m.ready) { clearTimeout(timer); resolve(); }
      if ('watching' in m) engine.watching = m.watching;
      if ('inputPending' in m) engine.inputPending = m.inputPending;
      engine.last = Date.now();
    });
    engine.done.then(() => {
      clearTimeout(timer);
      reject(Error('Chrome failed to start'));
    });
  })]).catch(e => { engine.terminate(); throw e; });
  await engine.ready;
  if (!active(record)) fail(403, 'Inactive token');
}

async function browserCall(record, method, path, body, filename) {
  if (path === '/input' && !engines.get(record.id)?.inputPending) fail(409, 'No pending input request');
  if (busy.has(record.id)) fail(409, 'Browser busy');
  busy.add(record.id);
  try {
    await start(record);
    if (!active(record)) fail(403, 'Inactive token');
    const result = await request(record, method, path, body, filename);
    if (!active(record)) fail(403, 'Inactive token');
    return result;
  } finally {
    busy.delete(record.id);
    const engine = engines.get(record.id);
    if (engine) engine.last = Date.now();
  }
}

// Persist the invalidation before touching a worker. Failed transitions keep the
// token quarantined until cleanup succeeds, including across gateway restarts.
async function reconcile(record) {
  if (transitions.has(record.id)) fail(409, 'Operation in progress');
  transitions.add(record.id);
  try {
    const deleting = record.pending === 'delete';
    await stop(record, true);
    if (deleting) records.delete(record.id);
    else records.set(record.id, { ...record, pending: null });
    try { persist(); } catch (e) { records.set(record.id, record); throw e; }
  } finally { transitions.delete(record.id); }
}

async function create(input) {
  if (!input || typeof input.name !== 'string' || !input.name.trim() || input.name.length > 64 ||
      /[\x00-\x1f]/.test(input.name) || Object.keys(input).some(k => !['name','evaluate'].includes(k)) ||
      ('evaluate' in input && typeof input.evaluate !== 'boolean')) fail(400, 'Expected name and optional evaluate boolean');
  if (records.size >= count) fail(409, 'Token limit reached');
  const token = 'cb_' + crypto.randomBytes(32).toString('base64url');
  const record = { id: id(), name: input.name.trim(), evaluate: input.evaluate === true,
    hash: digest(token), generation: id(), createdAt: new Date().toISOString(), pending: null };
  records.set(record.id, record);
  try { persist(); } catch (e) { records.delete(record.id); throw e; }
  return { ...metadata(record), token };
}

async function change(record, pending, disconnect) {
  if (!active(record)) fail(409, 'Operation in progress');
  const next = { ...record, generation: id(), pending };
  records.set(record.id, next);
  try { persist(); } catch (e) { records.set(record.id, record); throw e; }
  inflight.get(record)?.destroy(Object.assign(Error('Token invalidated'), { status: 403 }));
  disconnect(record);
  await reconcile(next);
}

function metadata({ id, name, evaluate, createdAt }) { return { id, name, evaluate, createdAt }; }
async function describe(record) {
  const engine = engines.get(record.id);
  const status = record.pending || (engine ? 'running' : 'idle');
  return { ...metadata(record), status, inputPending: !!engine?.inputPending };
}
function authenticate(token) {
  if (!/^cb_[a-zA-Z0-9_-]{43}$/.test(token)) return;
  const hash = digest(token);
  return [...records.values()].find(r => !r.pending && r.hash === hash);
}

async function init() {
  if (fs.existsSync(registry)) {
    for (const record of JSON.parse(fs.readFileSync(registry))) {
      if (!/^[a-f0-9]{32}$/.test(record.id)) throw Error('Invalid registry');
      records.set(record.id, record);
    }
  }
  fs.accessSync('/state', fs.constants.W_OK);
  const check = spawnSync(launcher, landlock ? ['check'] : namespace, {
    env: { PATH: process.env.PATH, CHECK_NAMESPACE: '1' }, timeout: 5000
  });
  if (check.status !== 0) throw Error('Browser isolation check failed for ' + mode + ' (see README). ' + check.stderr);
  remove(registry + '.new');
  remove('/tmp/cb');
  fs.mkdirSync('/tmp/cb', { mode: 0o700 });
  fs.mkdirSync('/tmp/.X11-unix', { mode: 0o700, recursive: true });

  setInterval(() => {
    for (const [key, e] of engines) {
      if (e.stopping || e.watching || e.inputPending || busy.has(key) || Date.now() - e.last < idle * 1000) continue;
      const record = records.get(key);
      if (active(record)) stop(record, false).catch(() => console.error('Idle cleanup failed'));
    }
  }, 1000);
  const retry = () => {
    for (const r of records.values()) if (r.pending && !transitions.has(r.id)) reconcile(r).catch(() => {});
  };
  retry();
  setInterval(retry, 5000);
}
async function shutdown() {
  shuttingDown = true;
  await Promise.all([...records.values()].map(record => stop(record, false)));
}
module.exports = { count, parallel, shutdown, init, records, active, socketPath, start, browserCall, create, describe, change, authenticate };
