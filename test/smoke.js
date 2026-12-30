// Executed by docker exec in an isolated release candidate with disposable state.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { once } = require('node:events');
const { WebSocket } = require('ws');
const base = 'http://127.0.0.1:8080';
const management = '/management/tokens';
const { MANAGEMENT_KEY, AUTH_PASSWORD } = process.env;
const bearer = value => ({ authorization: 'Bearer ' + value });
const manager = bearer(MANAGEMENT_KEY);
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function api(status, method, path, headers = {}, body) {
  const response = await fetch(base + path, { method, headers,
    body: body && typeof body === 'object' ? JSON.stringify(body) : body });
  const type = response.headers.get('content-type') || '';
  const data = type.includes('application/json') ? await response.json() :
    type.startsWith('text/') ? await response.text() : Buffer.from(await response.arrayBuffer());
  assert.equal(response.status, status, method + ' ' + path + ' returned ' + response.status +
    (data?.error ? ' ' + data.error : ''));
  return { data, headers: response.headers };
}
async function test() {
  const get = async (path, h, status=200) => (await api(status,'GET',path,h)).data;
  assert.match(await get('/guide'), /\/actions/);
  assert.match(await get('/', {}, 401), /id="pw"/);
  await get('/version', {}, 401);
  await api(401, 'POST', '/login', {}, 'password=wrong');
  await api(401, 'POST', '/login', {}, 'password=' + MANAGEMENT_KEY);
  const login = await api(204, 'POST', '/login', {}, new URLSearchParams({password:AUTH_PASSWORD}).toString());
  const cookie = login.headers.get('set-cookie').split(';')[0];
  assert(!cookie.includes(AUTH_PASSWORD));
  const human = { cookie };
  assert.equal((await get('/version', human)).version, process.env.CB_VERSION);
  assert.match(await get('/', human), /New agent token/);
  await get('/', manager, 401);
  await get(management, bearer(AUTH_PASSWORD), 401);
  await get(management, { ...human, origin: 'https://invalid.example' }, 403);
  const first = (await api(201,'POST',management,manager,{name:'Alpha',evaluate:true})).data;
  const second = (await api(201,'POST',management,human,{name:'Beta'})).data;
  const A = bearer(first.token), B = bearer(second.token);
  const info = management + '/' + first.id;
  const list = await get(management,manager);
  assert(list.tokens.some(t => t.id === first.id && t.evaluate && t.status === 'idle'));
  assert(!JSON.stringify(list).includes(first.token));
  assert(!fs.readFileSync('/state/tokens.json','utf8').includes(first.token));
  assert.equal((await get(info,manager)).name,'Alpha');
  await get(management,A,403);
  await get('/view/' + first.id,A,401);
  await get('/view/' + first.id,manager,401);
  assert.match(await get('/view/' + first.id,human),/Follow agent/);
  await get('/session',human,403);
  await get('/session',manager,403);
  await get('/session',bearer(AUTH_PASSWORD),401);
  await get('/session?token=' + first.token,{},404);
  await get('/cdp/json/version',A,404);
  await api(404,'POST','/exec',A,'return 1');
  const actions = async (key, body, status=200) => (await api(status,'POST','/actions',key,body)).data.results;
  const evaluate = expression => ({ action: 'evaluate', expression });
  await actions(human,{action:'title'},403);
  await actions(manager,{action:'title'},403);
  await actions(B,[{action:'title'},evaluate('true')],403);
  await actions(A,{action:'screenshot',path:'/tmp/file'},400);
  await actions(A,{action:'__proto__'},400);
  await actions(A,{action:'goto',url:'file:///etc/hosts'},400);
  const request = { action: 'requestInput', selector: '#password' };
  await actions(A,request,403);
  await actions(B,{...request, value:'bad'},400);
  await actions(B,[request,{action:'click',selector:'#submit'}],400);
  const replyPath = '/view/' + second.id + '/input';
  const reply = { id: 'unknown', value: 'operator-only' };
  const headers = { origin: base, 'content-type': 'application/json' };
  for (const credential of [B, A, manager, {...human,...B}])
    await api(403,'POST',replyPath,{...headers,...credential},reply);
  await api(401,'POST',replyPath,headers,reply);
  await api(403,'POST',replyPath,human,reply);
  await api(403,'POST',replyPath,{...headers,...human,origin:'https://invalid.example'},reply);
  await api(400,'POST',replyPath,{...headers,...human},{...reply,selector:'#other'});
  await api(409,'POST',replyPath,{...headers,...human},reply);
  await api(404,'POST','/input',B,reply);
  assert.equal((await get(management + '/' + second.id,human)).status,'idle');
  console.log('PASS separate authentication, permissions and input validation');

  const [a,b] = await Promise.all([
    actions(A,[evaluate('document.title = "Alpha"; document.body.innerHTML = "<input id=i><input id=file type=file><h1>Sample</h1>"; navigator.userAgent'),
      {action:'fill',selector:'#i',value:'private-input'}, {action:'title'}, {action:'text',selector:'h1'},
      {action:'attributes',selector:'#i'}, {action:'screenshot'}, {action:'pdf'}]),
    actions(B,{action:'title'})
  ]);
  assert.match(a[0], /Chrome\//);
  assert(!a[0].includes('Headless'));
  assert.equal(a[1],null);
  assert.equal(a[2],'Alpha');
  assert.equal(a[3],'Sample');
  assert.equal(a[4].id,'i');
  assert.equal(b[0],'');
  await actions(B,request,422); // about:blank cannot receive operator input
  await actions(B,{action:'inputStatus',id:'unknown'},404);
  assert.equal((await get('/files/' + a[5].fileId,A))[0],137);
  assert.equal((await get('/files/' + a[6].fileId,A)).slice(0,4).toString(),'%PDF');
  await get('/files/' + a[5].fileId,B,404);
  const file = (await api(201,'POST','/files',{...A,'x-file-name':'hello.txt'},'Hello')).data;
  await actions(A,{action:'upload',selector:'#file',fileId:file.fileId});
  assert.equal((await actions(A,evaluate('document.querySelector("#file").files[0].name')))[0],'hello.txt');
  const [tabs] = await actions(A,{action:'listTabs'});
  assert.equal(tabs.length,1);
  const [id,all] = await actions(A,[{action:'openTab'},{action:'listTabs'}]);
  assert.equal(all.length,2);
  await actions(B,{action:'switchTab',id},404);
  const [,,title] = await actions(A,[{action:'closeTab'},{action:'switchTab',id:tabs[0].id},{action:'title'}]);
  assert.equal(title,'Alpha');
  assert(!JSON.stringify(await get('/session',A)).includes('private-input'));
  assert(!JSON.stringify(await get('/session',B)).includes('Alpha'));
  await api(200,'POST','/session/reset',B);
  assert.deepEqual((await get('/session',B)).steps,[]);
  console.log('PASS desktop Chrome, tabs, files, PDF, redaction and token isolation');

  const wsUrl = 'ws://127.0.0.1:8080/stream/' + first.id;
  for (const h of [A,manager,{cookie,origin:'https://invalid.example'}]) {
    const blocked = new WebSocket(wsUrl,{headers:{origin:base,...h}});
    const [e] = await once(blocked,'error');
    assert.match(e.message,/403/);
  }
  const ws = new WebSocket(wsUrl,{headers:{cookie,origin:base}});
  await new Promise((resolve,reject) => {
    const timer = setTimeout(() => reject(Error('No live frame')),6000);
    ws.on('message',data => {
      const m = JSON.parse(data);
      if (m.type === 'frame') { clearTimeout(timer); resolve(); }
    });
    ws.on('error',reject);
  });
  await api(204,'POST',management + '/' + second.id + '/reset',manager);
  assert(!fs.existsSync('/state/' + second.id));
  assert.equal((await actions(B,{action:'title'}))[0],'');
  const closed = once(ws,'close');
  const inflight = fetch(base + '/actions',{ method:'POST', headers:A,body:'{"action":"wait","ms":9000}' })
    .then(r => r.status, () => 0);
  await sleep(200);
  await api(204,'DELETE',info,manager);
  assert.notEqual(await inflight,200);
  await closed;
  await get('/session',A,401);
  await get(info,manager,404);
  for (const dir of ['/tmp/cb/','/state/']) assert(!fs.existsSync(dir + first.id));
  assert(!fs.readFileSync('/state/tokens.json','utf8').includes(first.id));
  assert.equal((await actions(B,{action:'title'}))[0],'');
  const local = await api(422,'POST','/actions',B,{ action:'goto', url:base + '/guide' });
  assert.equal(local.data.ok,false);
  await api(204,'DELETE',management + '/' + second.id,human);
  if (process.env.BROWSER_ISOLATION === 'landlock') {
    const launching = (await api(201,'POST',management,manager,{name:'Launching'})).data;
    const firstRequest = fetch(base + '/actions', { method:'POST', headers:bearer(launching.token),
      body:'{"action":"wait","ms":9000}' }).then(r => r.status, () => 0);
    for (let i = 0; i < 100 && !fs.existsSync('/tmp/cb/' + launching.id); i++) await sleep(10);
    assert(fs.existsSync('/tmp/cb/' + launching.id));
    await api(204,'DELETE',management + '/' + launching.id,manager);
    assert.notEqual(await firstRequest,200);
    assert(!fs.existsSync('/state/' + launching.id));
    assert(!fs.existsSync('/tmp/cb/' + launching.id));
    // A shared PID namespace lacks kernel teardown when the engine exits.
    for (const pid of fs.readdirSync('/proc').filter(p => /^\d+$/.test(p))) {
      let name;
      try { name = fs.readFileSync('/proc/' + pid + '/comm','utf8').trim(); }
      catch (e) { if (e.code === 'ENOENT') continue; throw e; }
      assert(!/^(chrome|Xvfb|guard)/.test(name), 'Leftover browser process: ' + name);
    }
    console.log('PASS all Landlock browser descendants reaped');
  }
  await api(204,'POST','/logout',human);
  await get(management,human,401);
  console.log('PASS viewer, reset, in-flight revocation, erasure, loopback block and logout');
}
test().then(() => process.exit(0)).catch(e => {console.error(e); process.exit(1);});
