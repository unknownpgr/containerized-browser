'use strict';
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { fail, read, json, parse } = require('./http');
const MAX_FILE = 8 * 1024 * 1024;
const FILE_PATH = /^\/files\/[a-f0-9-]{36}$/;
const schema = {
  goto: 'url', reload: '', back: '', forward: '', title: '', url: '',
  click: 'selector', hover: 'selector', drag: 'selector target', scroll: 'x y',
  type: 'selector value', fill: 'selector value', press: 'key selector?', select: 'selector value',
  requestInput: 'selector', inputStatus: 'id', cancelInput: 'id',
  text: 'selector', html: 'selector?', attributes: 'selector', exists: 'selector',
  snapshot: 'selector?', waitForSelector: 'selector', waitForURL: 'url', wait: 'ms',
  openTab: 'url?', closeTab: '', switchTab: 'id', listTabs: '',
  screenshot: 'selector? fullPage?', pdf: '', upload: 'selector fileId', download: 'selector',
  network: '', evaluate: 'expression'
};

function validate(batch, evaluate) {
  if (!Array.isArray(batch) || batch.length < 1 || batch.length > 32) fail(400, 'Expected 1–32 actions');
  for (const [index, item] of batch.entries()) {
    if (!item || typeof item.action !== 'string' || !Object.hasOwn(schema, item.action))
      fail(400, 'Unknown action');
    const { action } = item;
    if (action === 'evaluate' && !evaluate) fail(403, 'Page JavaScript disabled for this token');
    if (action === 'requestInput') {
      if (evaluate) fail(403, 'Operator input requires a token with page JavaScript disabled');
      if (index !== batch.length - 1) fail(400, 'requestInput must end the batch');
    }
    const fields = schema[action].split(' ').filter(Boolean);
    for (const key of Object.keys(item)) {
      if (key !== 'action' && !fields.includes(key) && !fields.includes(key + '?')) fail(400, 'Unexpected field');
    }
    for (const f of fields) {
      const key = f.replace(/\?$/, '');
      if (f.endsWith('?') && !Object.hasOwn(item, key)) continue;
      const v = item[key];
      const valid = key === 'fullPage' ? typeof v === 'boolean'
        : key === 'ms' ? Number.isInteger(v) && v >= 0 && v <= 10000
        : ['x','y'].includes(key) ? Number.isInteger(v) && Math.abs(v) <= 100000
        : typeof v === 'string' && (v.length || key === 'value') && v.length <= (key === 'expression' ? 32768 : 4096);
      if (!valid) fail(400, 'Invalid ' + key);
    }
    if (item.url && action !== 'waitForURL') {
      let u;
      try { u = new URL(item.url); } catch { fail(400, 'Invalid URL'); }
      if (!['https:', 'http:'].includes(u.protocol) || u.username || u.password)
        fail(400, 'Only HTTP(S) URLs without credentials are supported');
    }
  }
}

function redacted(item) {
  const copy = { ...item };
  for (const k of ['value','key','expression','fileId']) if (k in copy) copy[k] = '[redacted]';
  if (copy.url) copy.url = copy.url.split(/[?#]/)[0];
  return copy;
}

function createActions({ getPage, pages, choose, idOf, input }) {
  const files = new Map(), traffic = [];
  const history = process.env.PROFILE + '/history.json';
  const steps = fs.existsSync(history) ? JSON.parse(fs.readFileSync(history)) : [];
  function save() {
    fs.writeFileSync(history + '.tmp', JSON.stringify(steps), { mode: 0o600 });
    fs.renameSync(history + '.tmp', history);
  }
  let total = 0;
  function file(bytes, name, type) {
    if (files.size >= 32 || bytes.length > MAX_FILE || total + bytes.length > MAX_FILE * 4)
      fail(413, 'File quota exceeded');
    const fileId = randomUUID();
    name = (name || 'file.bin').replace(/[^a-zA-Z0-9._-]/g, '_').slice(-120);
    files.set(fileId, { bytes, name, type });
    total += bytes.length;
    return { fileId, name, type, size: bytes.length };
  }
  function observe(response) {
    const u = response.url();
    if (!/^https?:/.test(u)) return;
    traffic.push({ url: u.split(/[?#]/)[0].slice(0, 2048), status: response.status(),
      method: response.request().method(), type: response.request().resourceType() });
    if (traffic.length > 100) traffic.shift();
  }

  async function run(a) {
    if (a.action === 'inputStatus') return input.status(a.id);
    if (a.action === 'cancelInput') return input.cancel(a.id);
    await input.check(a);
    const page = await getPage();
    const el = page.locator(a.selector || 'body');
    const nav = { waitUntil: 'domcontentloaded', timeout: 18000 };
    switch (a.action) {
      case 'goto': await page.goto(a.url, nav); return page.url();
      case 'reload': await page.reload(nav); return page.url();
      case 'back': await page.goBack(nav); return page.url();
      case 'forward': await page.goForward(nav); return page.url();
      case 'title': return page.title();
      case 'url': return page.url();
      case 'click': return el.click();
      case 'hover': return el.hover();
      case 'drag': return el.dragTo(page.locator(a.target));
      case 'scroll': return page.mouse.wheel(a.x, a.y);
      case 'type': return el.pressSequentially(a.value);
      case 'fill': return el.fill(a.value);
      case 'requestInput': return input.request(page, el);
      case 'press': return a.selector ? el.press(a.key) : page.keyboard.press(a.key);
      case 'select': return el.selectOption({ value: a.value });
      case 'text': return el.innerText();
      case 'html': return a.selector ? el.innerHTML() : page.content();
      case 'attributes': return el.evaluate(e => Object.fromEntries([...e.attributes].map(v => [v.name,v.value])));
      case 'exists': return (await el.count()) > 0;
      case 'snapshot': return el.ariaSnapshot();
      case 'waitForSelector': return el.waitFor({ state: 'visible' });
      case 'waitForURL': return page.waitForURL(a.url, nav);
      case 'wait': return page.waitForTimeout(a.ms);
      case 'openTab': {
        if (pages().length >= 12) fail(409, 'Tab limit reached');
        const tab = await page.context().newPage();
        choose(tab);
        if (a.url) await tab.goto(a.url, nav);
        return idOf(tab);
      }
      case 'closeTab': {
        if (pages().length === 1) await page.context().newPage();
        await page.close();
        return;
      }
      case 'switchTab':
        for (const tab of pages()) if (await idOf(tab) === a.id) {
          await tab.bringToFront();
          choose(tab);
          return a.id;
        }
        fail(404, 'Unknown tab');
        break;
      case 'listTabs': return Promise.all(pages().map(async t => ({
        id: await idOf(t), url: t.url(), title: await t.title(), current: t === page
      })));
      case 'screenshot': return file(a.selector ? await el.screenshot() : await page.screenshot({
        fullPage: !!a.fullPage }), 'page.png', 'image/png');
      case 'pdf': return file(await page.pdf({ format: 'A4' }), 'page.pdf', 'application/pdf');
      case 'upload': {
        const f = files.get(a.fileId);
        if (!f) fail(404, 'Unknown file');
        return el.setInputFiles({ name: f.name, mimeType: f.type, buffer: f.bytes });
      }
      case 'download': {
        const [download] = await Promise.all([page.waitForEvent('download'), el.click()]);
        try {
          const stream = await download.createReadStream();
          return file(await read(stream, MAX_FILE), download.suggestedFilename(), 'application/octet-stream');
        } finally { await download.delete(); }
      }
      case 'network': return traffic.slice();
      // A string evaluated by Chrome in the page. No Node compilation or host bindings.
      case 'evaluate': return page.evaluate(a.expression, undefined, undefined, false);
      default: fail(400, 'Unknown action');
    }
  }

  async function handle(req, res) {
    const route = req.method + ' ' + req.url;
    if (route === 'POST /input') return json(res, 200, await input.reply(parse(await read(req))));
    if (route === 'GET /session') return json(res, 200, { steps });
    if (route === 'POST /session/reset') { steps.length = 0; save(); return json(res, 200, { ok: true }); }
    if (route === 'POST /files') {
      const bytes = await read(req, MAX_FILE);
      return json(res, 201, file(bytes, req.headers['x-file-name'], 'application/octet-stream'));
    }
    if (FILE_PATH.test(req.url)) {
      const id = req.url.slice(7), f = files.get(id);
      if (!f) fail(404, 'Unknown file');
      if (req.method === 'DELETE') {
        files.delete(id);
        total -= f.bytes.length;
        return json(res, 200, { ok: true });
      }
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': f.type });
        return res.end(f.bytes);
      }
    }
    if (route !== 'POST /actions') fail(404, 'Not found');
    const body = parse(await read(req));
    const batch = Array.isArray(body) ? body : [body];
    validate(batch, req.headers['x-evaluate'] === 'yes');
    const results = [];
    let size = 0;
    for (const item of batch) {
      try {
        const result = await run(item) ?? null;
        size += Buffer.byteLength(JSON.stringify(result));
        if (size > 2 * 1024 * 1024) fail(413, 'Result too large');
        results.push(result);
        if (item.action === 'inputStatus') continue;
        steps.push({ ts: Date.now(), ...redacted(item) });
        if (steps.length > 250) steps.shift();
        save();
      } catch (e) {
        const message = e.status ? e.message : e.name === 'TimeoutError' ? 'Timed out' : 'Browser action failed';
        return json(res, e.status || 422, { ok: false, index: results.length, action: item.action, error: message, results });
      }
    }
    json(res, 200, { ok: true, results });
  }
  return { handle, observe };
}
module.exports = { createActions, validate, redacted, MAX_FILE, FILE_PATH };
