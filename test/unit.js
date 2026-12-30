'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { isPublic, resolveHost } = require('../src/lib/egress');
const { validate, redacted } = require('../src/lib/actions');

test('deny local, mixed, reserved, metadata and IPv6 addresses', async () => {
  for (const ip of ['0.0.0.0','127.1.2.3','10.0.0.1','169.254.169.254','168.63.129.16','100.64.0.1',
    '192.168.0.1','172.17.0.1','198.18.0.1','::1','::ffff:127.1.1.1','224.0.0.1','255.255.255.255'])
    assert.equal(isPublic(ip),false,ip);
  assert(isPublic('93.184.216.34'));
  await assert.rejects(resolveHost('example.org', async () => ['8.8.8.8','10.1.2.3']));
  await assert.rejects(resolveHost(new URL('http://2130706433').hostname));
  assert.equal(await resolveHost('example.org', async () => ['8.8.8.8']), '8.8.8.8');
});

test('strict, total validation before dispatch', () => {
  for (const item of [{action:'exec'}, {action:'constructor'}, {action:'goto',url:'javascript:void(0)'},
    {action:'wait',ms:-1}, {action:'upload',fileId:1,selector:''}, {action:'screenshot', path:'/etc/passwd'},
    {action:'fill',value:42,selector:'x'}, {action:'click',selector:{}}, {action:'evaluate',expression:'true'}])
    assert.throws(() => validate([{action:'title'},item],false));
  validate([{action:'evaluate',expression:'true'}],true);
  assert.equal(redacted({action:'fill',value:'secret'}).value,'[redacted]');
});

const { EventEmitter } = require('node:events');
const { createInput, validateReply } = require('../src/lib/input');

test('only standard agents can request a field, only the viewer supplies its value', () => {
  const request = { action: 'requestInput', selector: '#password' };
  validate([{ action: 'title' }, request], false);
  assert.throws(() => validate([request], true), { status: 403 });
  assert.throws(() => validate([request, { action: 'click', selector: '#submit' }], false));
  for (const action of ['requestInput', 'inputStatus', 'cancelInput']) {
    const item = action === 'requestInput' ? request : { action, id: 'request' };
    validate([item], false);
    assert.throws(() => validate([{ ...item, value: 'no' }], false));
  }
  validateReply({ id: 'request', value: '  한글  ' });
  validateReply({ id: 'request', cancel: true });
  for (const extra of [{}, { value: '' }, { value: 'a'.repeat(4097) }, { value: 123 },
    { cancel: false }, { cancel: true, value: 'no' }, { value: 'no', selector: '#other' }])
    assert.throws(() => validateReply({ id: 'request', ...extra }), { status: 400 });
});

function fixture() {
  const page = Object.assign(new EventEmitter(), {
    url: () => 'https://example.org/login?private',
    mainFrame: () => 'main', isClosed: () => false, evaluate: async () => 42
  });
  const target = { url: page.url(), document: 42, type: 'password', label: 'Password' };
  let filled = false;
  const handle = {
    scrollIntoViewIfNeeded: async () => {},
    evaluate: async (fn, args) => {
      if (!args) return filled || target;
      assert.equal(args.target, target);
      assert.equal(args.value, '  테스트 "😃"  ');
      return filled = true;
    },
    dispose: async () => {}
  };
  const notifications = [];
  const input = createInput({ getPage: async () => page, idOf: async () => 'tab',
    notify: p => notifications.push(p), viewPath: '/view/test' });
  const request = () => input.request(page, { elementHandle: async () => handle });
  return { page, input, request, notifications, handle };
}

test('one-shot requests pause actions, hide replies and guard password reads', async () => {
  const { input, request, notifications } = fixture();
  const { id } = await request();
  assert.equal(input.prompt().origin, 'https://example.org');
  assert.equal(input.status(id).status, 'pending');
  await assert.rejects(input.check({ action: 'click' }), { status: 409 });
  const reply = { id, value: '  테스트 "😃"  ' };
  await assert.rejects(input.reply({ ...reply, id: 'other' }), { status: 404 });
  assert.deepEqual(await input.reply(reply), { id, status: 'filled' });
  assert.equal(notifications.at(-1), null);
  assert(!JSON.stringify([notifications, input.status(id)]).includes('테스트'));
  await assert.rejects(input.reply(reply), { status: 409 });
  for (const action of ['snapshot','screenshot','html','attributes','network','evaluate','press','requestInput'])
    await assert.rejects(input.check({ action }), { status: 409 });
  await input.check({ action: 'click' });
  await input.check({ action: 'press', key: 'Enter' });
  await input.check({ action: 'fill', value: '' });
});

test('requests close on cancellation, navigation, tab close and timeout', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { page, input, request } = fixture();
  const first = await request();
  assert.equal(input.cancel(first.id).status, 'cancelled');
  const second = await request();
  assert.throws(() => input.status(first.id), { status: 404 });
  page.emit('framenavigated', 'subframe');
  assert.equal(input.status(second.id).status, 'pending');
  page.emit('framenavigated', 'main');
  assert.equal(input.status(second.id).status, 'stale');
  const third = await request();
  page.emit('close');
  assert.equal(input.status(third.id).status, 'stale');
  const last = await request();
  t.mock.timers.tick(300000);
  assert.equal(input.status(last.id).status, 'expired');
  await assert.rejects(input.reply({ id: last.id, value: 'late' }), { status: 409 });
  assert.equal(page.listenerCount('close') + page.listenerCount('framenavigated'), 0);
  await input.check({ action: 'snapshot' });
});

test('browser failures never echo or retry operator input', async () => {
  const { input, request, handle } = fixture();
  const { id } = await request();
  handle.evaluate = async (_, args) => { throw Error(args.value); };
  const reply = { id, value: 'never echo this' };
  assert.deepEqual(await input.reply(reply), { id, status: 'failed' });
  await assert.rejects(input.reply(reply), { status: 409 });
});
