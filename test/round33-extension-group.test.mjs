// Round 33: one tab group for every agent and every session. Its name shows whether an agent is at work.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createCdpBridgeServer, probeBridge } from '../src/cdp-bridge.mjs';
import { installExtension, readPair } from '../src/extension-upstream.mjs';
import { loadPlaywright } from '../src/playwright-loader.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});
async function until(fn, ms = 20000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(100); }
  return null;
}

describe('round 33: one tab group', { timeout: 100000 }, () => {
  let chromium, owner, bridge, profile, worker, port, web, base;
  const groups = () => worker.evaluate(async () => Promise.all((await chrome.tabGroups.query({})).map(async (g) =>
    `${g.title}|${g.color}|${(await chrome.tabs.query({ groupId: g.id })).length}`)));
  const connect = async () => {
    const b = await chromium.connectOverCDP(bridge.bridgeHttpUrl, { timeout: 30000 });
    return { b, ctx: b.contexts()[0] };
  };
  const idle = () => {
    const { token } = JSON.parse(fs.readFileSync(path.join(process.env.TURBO_BROWSER_HOME, `bridge-${port}.json`), 'utf8').toString().trim() || '{}');
    return fetch(`${bridge.bridgeHttpUrl.replace(/[?].*/, '').replace(/\/$/, '')}/idle`, { method: 'POST', headers: token ? { 'x-turbo-bridge-token': token } : {} });
  };
  const glows = (page) => page.evaluate(() => { const h = document.querySelector('html > turbo-glow'); return Boolean(h) && getComputedStyle(h).opacity !== '0'; });

  before(async () => {
    ({ chromium } = await loadPlaywright());
    web = http.createServer((q, r) => { r.setHeader('content-type', 'text/html'); r.end(`<title>${q.url}</title><button>b</button>`); });
    await new Promise((r) => web.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${web.address().port}`;
    port = await freePort();
    const dir = installExtension(port);
    bridge = await createCdpBridgeServer({ upstreamUrl: 'extension', port, extensionSecret: readPair().secret });
    profile = fs.mkdtempSync(path.join(os.tmpdir(), 'turbo-grp-'));
    owner = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true, args: [`--disable-extensions-except=${dir}`, `--load-extension=${dir}`] });
    await until(async () => (await probeBridge(port))?.upstreamConnected);
    worker = owner.serviceWorkers()[0] || await owner.waitForEvent('serviceworker');
    await worker.evaluate(() => { CALM = 2000; });         // 20 s in real use
  });
  after(async () => {
    web?.close();
    await bridge?.close().catch(() => {});
    await Promise.race([owner?.close().catch(() => {}), sleep(20000)]);
    try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 }); } catch { /* Chrome may still be closing */ }
  });

  it('tabs of two sessions share one group, and the owner\'s tab stays out of it', async () => {
    const one = await connect();
    await one.ctx.newPage();
    await one.ctx.newPage();
    const two = await connect();
    await two.ctx.newPage();
    assert.deepEqual(await until(async () => { const g = await groups(); return g[0]?.endsWith('|3') && g; }), ['\u2705 Turbo|green|3']);
    await one.b.close(); await two.b.close();
  });

  it('works: hourglass and glow, through pauses and navigations; then waits again', async () => {
    const { b, ctx } = await connect();
    const page = await ctx.newPage();
    const seen = owner.pages().at(-1);
    await page.goto(`${base}/a`);
    await page.click('button');
    assert.ok(await until(async () => (await groups())[0]?.startsWith('\u23F3 Turbo|orange|')), String(await groups()));
    await sleep(3000);                                      // the agent thinks
    assert.equal(await glows(seen), true);
    await page.goto(`${base}/b`);
    assert.ok(await until(() => glows(seen), 5000), 'glow after a navigation');
    await idle();
    assert.ok(await until(async () => (await groups())[0]?.startsWith('\u2705 Turbo|green|')), String(await groups()));
    assert.ok(await until(async () => !(await glows(seen)), 5000), 'glow gone');
    await page.close();
    await b.close();
  });

  it('another session that ends does not make it look idle: not during a long command, nor right after one', async () => {
    const { b, ctx } = await connect();
    const page = await ctx.newPage();
    const s = await ctx.newCDPSession(page);
    await s.send('Turbo.work');
    const seen = [];
    const long = page.evaluate(() => new Promise((r) => setTimeout(r, 7000)));
    let running = true;
    void long.then(() => { running = false; });
    await sleep(500);
    await idle();
    while (running) { seen.push((await groups())[0]); await sleep(200); }
    const ended = Date.now();
    assert.ok(seen.length > 10 && seen.every((g) => g.startsWith('\u23F3 Turbo|orange|')), seen.join());
    await sleep(700);
    assert.ok((await groups())[0].startsWith('\u23F3'), 'the agent reads the answer');
    // The idle that came during the command still counts once it is quiet.
    assert.ok(await until(async () => (await groups())[0].startsWith('\u2705 Turbo|green|'), 6000), String(await groups()));
    assert.ok(Date.now() - ended >= 1500);
    await page.close();
    await b.close();
  });

  it('a second group with the name, as a restored session leaves it, is merged', async () => {
    await worker.evaluate(async () => {
      const t = await chrome.tabs.create({ url: 'about:blank', active: false });
      await chrome.tabGroups.update(await chrome.tabs.group({ tabIds: [t.id] }), { title: 'Turbo' });
      groupId = null;
    });
    const { b, ctx } = await connect();
    await ctx.newPage();
    assert.deepEqual(await until(async () => { const g = await groups(); return g.length === 1 && g[0].endsWith('|4') && g; }), ['\u2705 Turbo|green|4']);      // the restored tab was empty: a kept-open tab goes when a new one arrives
    await b.close();
  });

  it('tidy closes what a session that is gone left behind, and one empty tab stays', async () => {
    const one = await connect();
    const left = await one.ctx.newPage();
    await left.goto(`${base}/left`);
    await one.b.close();
    await worker.evaluate(() => { used.clear(); });        // long ago
    const { b, ctx } = await connect();
    const s = await ctx.newCDPSession(ctx.pages()[0]);
    await s.send('Turbo.tidy', {}).catch(() => {});
    assert.ok(await until(async () => (await groups())[0] === '\u2705 Turbo|green|1'), String(await groups()));
    assert.ok(!owner.pages().some((p) => p.url().endsWith('/left')));
    assert.ok(owner.pages().length >= 2, 'the owner\'s tab is still open');
    await b.close();
  });

  it('closing the own tabs shows waiting at once', async () => {
    const { b, ctx } = await connect();
    const page = await ctx.newPage();
    await page.goto(`${base}/own`);
    assert.ok(await until(async () => (await groups())[0].startsWith('\u23F3')));
    await worker.evaluate(() => { CALM = 60000; });
    const s = await ctx.newCDPSession(ctx.pages()[0]);
    await s.send('Turbo.tidy', {}).catch(() => {});
    assert.ok(await until(async () => (await groups())[0].startsWith('\u2705'), 3000), String(await groups()));
    await worker.evaluate(() => { CALM = 2000; });
    await page.close().catch(() => {});
    await b.close();
  });
});
