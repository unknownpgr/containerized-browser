'use strict';
const { randomUUID } = require('node:crypto');
const { fail } = require('./http');

const TTL = 5 * 60 * 1000;

function validateReply(body) {
  if (!body || typeof body.id !== 'string' || Object.keys(body).length !== 2 ||
      !(body.cancel === true || (typeof body.value === 'string' && body.value.length > 0 && body.value.length <= 4096)))
    fail(400, 'Expected request id and value or cancellation');
}

// Runs in Patchright's isolated world on the original element handle. Check and
// write in the same task. Never type via the currently focused element, which
// can change between a focus event and a keystroke.
function field(el, reply) {
  if (window !== top || location.protocol !== 'https:' || !el.isConnected ||
      !(el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement &&
        ['text', 'password', 'email', 'tel', 'search', 'url'].includes(el.type))) ||
      el.matches(':disabled') || el.readOnly || el.closest('[inert]') ||
      !el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) ||
      !el.offsetWidth || !el.offsetHeight) return null;

  const box = el.getBoundingClientRect();
  const root = el.getRootNode();
  if (root.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) !== el) return null;

  // Named form controls can shadow the form's action and method properties.
  const formProperty = key => el.form && Reflect.get(HTMLFormElement.prototype, key, el.form);
  const action = el.form ? new URL(formProperty('action')) : null;
  if (action && action.protocol !== 'https:') return null;
  const label = el.labels?.[0]?.innerText || el.getAttribute('aria-label') ||
    el.placeholder || el.name || el.id || '';
  const target = {
    url: location.href, document: performance.timeOrigin, action: action?.href, method: formProperty('method'),
    type: el.type, name: el.name, id: el.id, label: label.trim().slice(0, 120)
  };
  if (!reply) return target;
  if (Date.now() >= reply.expiresAt || Object.keys(target).some(k => target[k] !== reply.target[k]))
    return false;

  // Reject values the browser would silently normalize or truncate.
  const copy = el.cloneNode(false);
  copy.value = reply.value;
  if (copy.value !== reply.value || (el.maxLength >= 0 && reply.value.length > el.maxLength)) return false;
  el.value = reply.value;
  el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertReplacementText' }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
}

// One request per engine. The viewer reply never becomes an action or history
// step. A password guard retains the element handle, never the supplied string.
function createInput({ getPage, idOf, notify, viewPath }) {
  let pending, latest, password;
  function status(id) {
    if (!latest || latest.id !== id) fail(404, 'Unknown input request');
    return latest;
  }
  function stopWatching(request) {
    clearTimeout(request.timer);
    request.page.off('close', request.closed);
    request.page.off('framenavigated', request.navigated);
  }
  function finish(state) {
    stopWatching(pending);
    if (password !== pending) pending.handle.dispose().catch(() => {});
    pending = null;
    latest = { id: latest.id, status: state };
    notify(null);
    return latest;
  }
  async function request(page, locator) {
    if (!page.url().startsWith('https://')) fail(422, 'Input requires an HTTPS page');
    const handle = await locator.elementHandle({ state: 'visible' });
    try {
      await handle.scrollIntoViewIfNeeded();
      const tab = await idOf(page);
      const target = await handle.evaluate(field);
      if (!target || target.url !== page.url() || page.isClosed())
        fail(422, 'Expected a visible editable text field in the main HTTPS page');
      const id = randomUUID(), expiresAt = Date.now() + TTL;
      const prompt = { id, expiresAt, tab, origin: new URL(target.url).origin,
        formOrigin: target.action && new URL(target.action).origin, type: target.type, label: target.label,
        passwordInUrl: target.type === 'password' && !!target.name && target.method === 'get' };
      const closed = () => finish('stale');
      const navigated = frame => { if (frame === page.mainFrame()) closed(); };
      const timer = setTimeout(() => finish('expired'), TTL);
      page.once('close', closed);
      page.on('framenavigated', navigated);
      pending = { page, handle, target, prompt, closed, navigated, timer };
      latest = { id, status: 'pending', expiresAt, viewPath };
      notify(prompt);
      return latest;
    } catch (e) {
      await handle.dispose().catch(() => {});
      throw e;
    }
  }
  function cancel(id) {
    if (status(id).status !== 'pending') fail(409, 'Input request closed');
    return finish('cancelled');
  }
  async function reply(body) {
    validateReply(body);
    if (body.cancel) return cancel(body.id);
    const { status: state, expiresAt } = status(body.id);
    if (state !== 'pending') fail(409, 'Input request closed');
    if (Date.now() >= expiresAt) return finish('expired');
    const current = pending;
    const page = await getPage();
    if (pending !== current) return latest;
    if (page !== current.page) return finish('stale');

    // Stop navigation/expiry callbacks before the write. An input handler can
    // navigate synchronously. The worker serializes all requests including replies.
    stopWatching(current);
    if (current.target.type === 'password') password = current;
    try {
      const ok = await current.handle.evaluate(field, { target: current.target, expiresAt, value: body.value });
      if (!ok) password = null;
      return finish(ok ? 'filled' : 'stale');
    } catch {
      // Never surface browser exceptions or retry a possibly delivered value.
      return finish('failed');
    }
  }
  async function check({ action, key, value }) {
    if (pending) fail(409, 'Waiting for operator input');
    if (!password) return;
    // Keep reads (including snapshots and screenshots) locked even if the
    // page toggles password visibility. Allow submission and recovery.
    if (action === 'click' || action === 'closeTab' ||
        (action === 'press' && key === 'Enter') || (action === 'fill' && value === '')) return;
    const { handle, page, target } = password;
    if (!page.isClosed() && await page.evaluate(() => performance.timeOrigin) === target.document &&
        await handle.evaluate(el => el.isConnected && !!el.value))
      fail(409, 'Submit or clear the password before continuing');
    password = null;
    await handle.dispose().catch(() => {});
  }
  return { request, status, cancel, reply, check, prompt: () => pending?.prompt };
}

module.exports = { createInput, validateReply };
