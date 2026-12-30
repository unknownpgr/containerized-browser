// Exercise the page-side checks on a local fixture, without any external site.
'use strict';
const assert = require('node:assert/strict');
const { chromium } = require('patchright-core');
const { createInput } = require('./src/lib/input');

async function run() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  try {
    const page = await browser.newPage();
    await page.route('**/*', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: `
      <form method="post">
        <label for="pw">Passphrase</label><input type="password" id="pw" name="pass">
        <input type="hidden" name="action">
        <textarea id="note"></textarea><button>Submit</button>
      </form>
      <script>
        const field = document.querySelector('#pw');
        window.events = [];
        field.oninput = () => events.push('input');
        field.onchange = () => events.push('change');
        field.onfocus = () => document.querySelector('#note').focus();
      </script>` }));
    const input = createInput({ getPage: async () => page, idOf: async () => 'tab',
      notify() {}, viewPath: '/view/test' });
    const prompt = (selector = '#pw') => input.request(page, page.locator(selector));
    const sample = '  한글 "🧭" & $  ';
    const fill = async (request, value = sample) => (await input.reply({ id: request.id, value })).status;
    await page.goto('https://example.test/login');
    for (const mutation of [
      'pw.type = "text"', 'pw.disabled = true', 'pw.readOnly = true', 'pw.hidden = true',
      'pw.form.setAttribute("action", "https://other.test/")', 'pw.replaceWith(pw.cloneNode())',
      'document.querySelector("button").style = "position:fixed;inset:0"'
    ]) {
      const request = await prompt();
      await page.evaluate(mutation);
      assert.equal(await fill(request), 'stale');
      assert.equal(await page.inputValue('#pw'), '');
      await page.reload();
    }
    const password = await prompt();
    assert.equal(input.prompt().label, 'Passphrase');
    assert.equal(await fill(password), 'filled');
    assert.equal(await page.inputValue('#pw'), sample);
    assert.equal(await page.inputValue('#note'), '');
    assert.deepEqual(await page.evaluate('window.events', undefined, undefined, false), ['input','change']);
    await page.evaluate('pw.type = "text"');
    await assert.rejects(input.check({ action: 'snapshot' }), { status: 409 });
    await input.check({ action: 'click' });
    const [post] = await Promise.all([
      page.waitForRequest(req => req.method() === 'POST'), page.click('button')
    ]);
    assert.equal(new URLSearchParams(post.postData()).get('pass'), sample);
    await page.waitForLoadState();
    await input.check({ action: 'snapshot' });
    const multiline = sample + '\nsecond line';
    assert.equal(await fill(await prompt('#note'), multiline), 'filled');
    assert.equal(await page.inputValue('#note'), multiline);
    assert.equal(await fill(await prompt(), multiline), 'stale');
    assert.equal(await page.inputValue('#pw'), '');
    console.log('PASS operator input, field changes, password guard and exact text delivery');
  } finally { await browser.close(); }
}
run().catch(e => { console.error(e); process.exit(1); });
