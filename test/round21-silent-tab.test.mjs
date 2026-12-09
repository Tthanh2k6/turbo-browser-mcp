// Round 21: a tab that never answers session commands (occluded/background Chrome window, frozen tab) must not
// block the attach through the bridge, and a running bridge reached by its http URL is never swapped for a
// signed-out launch browser. Headless Chromium launched here; never the owner's Chrome and never ports 9222/9224.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { BrowserManager } from '../src/browser-manager.mjs';
import { bridgeStatePath, checkBridgeHealth, createCdpBridgeServer, probeBridge, probeBridgeSessions } from '../src/cdp-bridge.mjs';
import { loadPlaywright, resolveChromiumExecutable } from '../src/playwright-loader.mjs';

const freePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
    s.once('error', reject);
  });
const cap = (p, ms) =>
  Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`HANG after ${ms} ms`)), ms))]);

describe('round 21: a silent tab does not block the attach', () => {
  let chromium, upstream, bridge, bridgePort, client;
  before(async () => {
    ({ chromium } = await loadPlaywright());
    const cdpPort = await freePort();
    upstream = await chromium.launch({ headless: true, ...resolveChromiumExecutable(chromium, true), args: [`--remote-debugging-port=${cdpPort}`] });
    const ctx = upstream.contexts()[0] ?? (await upstream.newContext());
    const ok = await ctx.newPage();
    await ok.goto('data:text/html,<title>fine</title>');
    // A renderer stuck in a loop answers nothing at session level, like a tab in an occluded window.
    // The loop ends after 15 s so teardown does not wait on a renderer that never yields.
    const busy = await ctx.newPage();
    await busy.goto('data:text/html,<title>busy</title><script>setTimeout(()=>{const end=Date.now()+15000;while(Date.now()<end){}},50)</script>');
    await new Promise((r) => setTimeout(r, 400));
    const v = await (await fetch(`http://127.0.0.1:${cdpPort}/json/version`)).json();
    bridgePort = await freePort();
    bridge = await createCdpBridgeServer({ upstreamUrl: v.webSocketDebuggerUrl, port: bridgePort });
  });
  after(async () => {
    await client?.close().catch(() => {});
    await bridge?.close().catch(() => {});
    await upstream?.close().catch(() => {});
  });

  it('connectOverCDP through the bridge finishes quickly and leaves the silent tab out', async () => {
    const t0 = Date.now();
    client = await cap(chromium.connectOverCDP(bridge.bridgeHttpUrl, { timeout: 20000 }), 20000);
    assert.ok(Date.now() - t0 < 12000, `attach took ${Date.now() - t0} ms`);
    const pages = client.contexts()[0].pages();
    assert.ok(pages.some((p) => p.url().includes('fine')), 'the answering tab is attached');
    assert.ok(!pages.some((p) => p.url().includes('busy')), 'the silent tab is left out');
    const fine = pages.find((p) => p.url().includes('fine'));
    assert.equal(await cap(fine.evaluate('1+1'), 5000), 2);
  });

  it('the bridge reports the silent tab, and a new tab still works', async () => {
    const info = await probeBridge(bridgePort);
    assert.ok(info.stuckTargets.some((t) => String(t.url).includes('busy')), JSON.stringify(info.stuckTargets));
    const p = await cap(client.contexts()[0].newPage(), 10000);
    await p.goto('data:text/html,<title>new</title>');
    assert.equal(await cap(p.evaluate('3+3'), 5000), 6);
  });

  it('the deep health check sees a working bridge (attach answers) as ok', async () => {
    const s = await probeBridgeSessions(bridgePort);
    assert.equal(s.browserOk, true);
    assert.equal(s.attachOk, true);
    const h = await checkBridgeHealth(bridgePort, undefined, { deep: true });
    assert.equal(h.state, 'ok');
  });
});

describe('round 21: a running bridge reached by its http URL counts as the bridge', () => {
  it('attach failures through it give a clear error, never a signed-out launch browser', async () => {
    const port = await freePort();
    const token = 'tok-test-20';
    fs.mkdirSync(path.dirname(bridgeStatePath(port)), { recursive: true });
    fs.writeFileSync(bridgeStatePath(port), JSON.stringify({ token }));
    let upgrades = 0;
    const fake = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        Browser: 'Chrome/Fake', 'Protocol-Version': '1.3', turboBridge: true, tokenRequired: true, upstreamConnected: true,
        upstreamUrl: 'ws://127.0.0.1:1/devtools/browser/up',
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/turbo-bridge?token=${token}`,
        stuckTargets: [{ url: 'https://www.example.com/', title: 'Example', type: 'page' }],
      }));
    });
    const stuck = [];
    fake.on('upgrade', (_req, socket) => { upgrades++; stuck.push(socket); });
    await new Promise((r) => fake.listen(port, '127.0.0.1', r));
    const m = new BrowserManager({
      mode: 'auto', cdpUrl: `http://127.0.0.1:${port}/?token=${token}`, useBridge: true, bridgePort: port,
      cdpAutoTimeoutMs: 700, bridgeRetryMs: 1200,
    });
    try {
      await assert.rejects(
        m.tabsBatch([{ action: 'list' }]),
        /attaching through it failed.*not responding.*example\.com.*Not opening a separate signed-out browser/s
      );
      assert.equal(upgrades, 2, 'one try and one retry');
      assert.equal(m.connectionType, null);
    } finally {
      for (const sock of stuck) sock.destroy();
      fake.closeAllConnections?.();
      await new Promise((r) => fake.close(r));
      await m.close().catch(() => {});
    }
  });
});
