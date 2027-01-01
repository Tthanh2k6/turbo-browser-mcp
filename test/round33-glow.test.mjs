// Round 33: the tab an agent works in glows; pictures, page text and clicks are not affected.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { Glow } from '../src/glow.mjs';
import { loadPlaywright } from '../src/playwright-loader.mjs';

const has = (page) => page.evaluate(() => Boolean(document.querySelector('html > turbo-glow')));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe('round 33: glow', { timeout: 60000 }, () => {
  let browser, page, glow;
  before(async () => {
    browser = await (await loadPlaywright()).chromium.launch();
    page = await browser.newPage();
    await page.route('http://glow.test/**', (r) => r.fulfill({
      contentType: 'text/html', headers: { 'content-security-policy': "style-src 'none'; script-src 'none'" },
      body: '<title>t</title><button style="width:100vw;height:100vh">all</button>',
    }));
    await page.goto('http://glow.test/a');
    glow = new Glow({ enabled: true, lingerMs: 100 });
  });
  after(() => browser?.close());

  it('is there during a call, also after a navigation, and goes away afterwards', async () => {
    glow.begin('act_fast');
    await glow.use(page);
    await sleep(200);
    assert.equal(await has(page), true);
    const at = await page.evaluate(() => { const h = document.querySelector('html > turbo-glow'); return [getComputedStyle(h).position, (({ x, y }) => document.elementFromPoint(x + 2, y + 2).tagName)(document.querySelector('button').getBoundingClientRect()), document.documentElement.innerText]; });
    assert.deepEqual(at, ['fixed', 'BUTTON', 'all']);
    await page.goto('http://glow.test/b');
    await sleep(300);
    assert.equal(await has(page), true);
    glow.end('act_fast');
    await sleep(900);
    assert.equal(await has(page), false);
  });

  it('is taken off before a picture', async () => {
    glow.begin('act_fast'); await glow.use(page); glow.end('act_fast');
    glow.begin('capture_page'); await glow.use(page);
    assert.equal(await has(page), false);
    glow.end('capture_page');
  });

  it('is off when disabled', async () => {
    const off = new Glow({ enabled: false });
    off.begin('act_fast'); await off.use(page); await sleep(100);
    assert.equal(await has(page), false);
    off.end('act_fast');
  });
});
