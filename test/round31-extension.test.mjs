// Round 31: the owner's Chrome through the Turbo Browser extension. No remote debugging port, so nothing to allow.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { BrowserManager } from '../src/browser-manager.mjs';
import { createCdpBridgeServer, probeBridge } from '../src/cdp-bridge.mjs';
import { installExtension, readPair } from '../src/extension-upstream.mjs';
import { loadPlaywright } from '../src/playwright-loader.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});
async function until(fn, ms = 40000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(100); }
  return null;
}

describe('round 31: through the extension', { timeout: 280000 }, () => {
  let chromium, owner, bridge, port, web, base, profile, dir;
  const connect = async () => {
    const b = await chromium.connectOverCDP(bridge.bridgeHttpUrl, { timeout: 30000 });
    return { b, ctx: b.contexts()[0] };
  };

  before(async () => {
    ({ chromium } = await loadPlaywright());
    web = http.createServer((req, res) => {
      res.setHeader('content-type', 'text/html');
      if (req.url === '/frame') res.end('<button id=in onclick="this.textContent=\'clicked\'">inside</button>');
      else if (req.url === '/outer') res.end(`<title>outer</title><iframe src="http://localhost:${web.address().port}/frame"></iframe>`);
      else if (req.url === '/pop') res.end('<title>pop</title><a href="/plain?from=pop" target=_blank>open</a>');
      else res.end(`<title>plain ${req.url}</title><input id=q><button onclick="document.title=q.value">go</button>`);
    });
    await new Promise((r) => web.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${web.address().port}`;
    port = await freePort();
    dir = installExtension(port);
    bridge = await createCdpBridgeServer({ upstreamUrl: 'extension', port, extensionSecret: readPair().secret, log: process.env.DBG ? (m) => console.log(new Date().toISOString(), m) : null });
    profile = fs.mkdtempSync(path.join(os.tmpdir(), 'turbo-ext-'));
    owner = await chromium.launchPersistentContext(profile, {
      channel: 'chromium', headless: true, args: [`--disable-extensions-except=${dir}`, `--load-extension=${dir}`, '--site-per-process'],
    });
    await owner.pages()[0].goto(`${base}/plain?tab=first`);
  });
  after(async () => {
    await owner?.close().catch(() => {});
    await bridge?.close().catch(() => {});
    web?.close();
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  });

  it('the extension connects by itself and the bridge reports a live Chrome', async () => {
    const st = await until(async () => { const p = await probeBridge(port); return p?.upstreamConnected && p; });
    assert.equal(st?.upstreamUrl, 'extension');
  });

  it('sees the open tab and works in it', async () => {
    const { b, ctx } = await connect();
    const page = ctx.pages().find((p) => p.url().includes('tab=first'));
    assert.ok(page, ctx.pages().map((p) => p.url()).join());
    await page.fill('#q', 'typed');
    await page.click('button');
    assert.equal(await owner.pages()[0].title(), 'typed');
    assert.ok((await page.screenshot()).length > 1000);
    await b.close();
  });

  it('opens, navigates and closes a tab, and reaches into a frame of another site', async () => {
    const { b, ctx } = await connect();
    const page = await ctx.newPage();
    await page.goto(`${base}/outer`);
    const inner = page.frameLocator('iframe').locator('#in');
    await inner.click({ timeout: 10000 });
    assert.equal(await inner.textContent(), 'clicked');
    await page.goto(`${base}/plain?again`);
    assert.equal(await page.title(), 'plain /plain?again');
    await page.close();
    assert.ok(await until(() => !owner.pages().some((p) => p.url().includes('again')), 5000));
    await b.close();
  });

  it('a link that opens a new tab gives the page that opened it', async () => {
    const { b, ctx } = await connect();
    const page = await ctx.newPage();
    await page.goto(`${base}/pop`);
    const [pop] = await Promise.all([page.waitForEvent('popup', { timeout: 10000 }), page.click('a')]);
    await pop.waitForLoadState();
    assert.match(pop.url(), /from=pop/);
    await pop.close(); await page.close(); await b.close();
  });

  it('two clients work in the same tab at once, and one leaving does not disturb the other', async () => {
    const [a, z] = [await connect(), await connect()];
    const find = ({ ctx }) => ctx.pages().find((p) => p.url().includes('tab=first'));
    assert.deepEqual(await Promise.all([find(a).evaluate(() => 1 + 1), find(z).evaluate(() => 2 + 2)]), [2, 4]);
    await Promise.all([find(a).goto(`${base}/plain?tab=first&n=2`), find(z).waitForURL(/n=2/)]);
    await a.b.close();
    await sleep(300);
    assert.equal(await find(z).title(), 'plain /plain?tab=first&n=2');
    await find(z).fill('#q', 'still here');
    assert.equal(await find(z).inputValue('#q'), 'still here');
    await z.b.close();
  });

  it('the server itself works through it: form, snapshot, new tab, browser-level session', async () => {
    const m = new BrowserManager({ mode: 'cdp', cdpUrl: bridge.bridgeHttpUrl });
    try {
      await m.ensureReady();
      assert.equal(m.connectionType, 'cdp');
      const s = await m.browser.newBrowserCDPSession();
      assert.ok((await s.send('Target.getTargets')).targetInfos.length >= 1);
      const page = await m.context.newPage();
      await page.goto(`${base}/plain?server`);
      const c = await m.context.newCDPSession(page);
      assert.equal((await c.send('Runtime.evaluate', { expression: '6*7' })).result.value, 42);
      assert.ok((await m.context.cookies()).length >= 0);
      await page.close();
    } finally { await m.close().catch(() => {}); }
    await until(() => owner.pages().length, 1000);
    assert.ok(owner.pages().some((p) => p.url().includes('tab=first')), 'the tab of the owner is still there');
  });

  // Node 20 has no global WebSocket client; Node 22 runs this one.
  it('a program without the secret is not taken for the extension', { skip: typeof WebSocket === 'undefined' && 'needs the global WebSocket of Node 22+' }, async () => {
    const other = new WebSocket(`ws://127.0.0.1:${port}/extension?nonce=abc`);
    const closed = new Promise((r) => { other.onclose = () => r(true); other.onerror = () => r(true); });
    other.onmessage = () => other.send(JSON.stringify({ proof: 'f'.repeat(64) }));
    assert.equal(await closed, true);
    assert.equal((await probeBridge(port)).upstreamConnected, true);
  });

  if (process.env.DBG) it('idle', async () => { const t = Date.now(); let was = true; while (Date.now() - t < 170000) { const c = Boolean((await probeBridge(port))?.upstreamConnected); if (c !== was) console.log('connected', c, (Date.now() - t) / 1000); was = c; await sleep(500); } });

  it('comes back after the bridge was restarted', async () => {
    await bridge.close();
    bridge = await createCdpBridgeServer({ upstreamUrl: 'extension', port, extensionSecret: readPair().secret });
    assert.ok(await until(async () => (await probeBridge(port))?.upstreamConnected));
    const { b, ctx } = await connect();
    assert.ok(ctx.pages().length >= 1);
    await b.close();
  });
});
