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
