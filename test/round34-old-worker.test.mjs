// Round 34: after an update Chrome can run the old extension worker under the new manifest.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});
const port = await freePort();
process.env.TURBO_BROWSER_EXTENSION_PORT = String(port);      // read when the modules load
const { createCdpBridgeServer, probeBridge } = await import('../src/cdp-bridge.mjs');
const { installExtension, isOutdated, readPair } = await import('../src/extension-upstream.mjs');
const { BrowserManager } = await import('../src/browser-manager.mjs');
const { loadPlaywright } = await import('../src/playwright-loader.mjs');

describe('round 34: an old extension worker', { timeout: 90000 }, () => {
  let owner, bridge, profile, worker, web, base, manager;
  before(async () => {
    const { chromium } = await loadPlaywright();
    web = http.createServer((q, r) => { r.setHeader('content-type', 'text/html'); r.end(`<title>${q.url}</title>`); });
    await new Promise((r) => web.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${web.address().port}`;
    const dir = installExtension(port);
    bridge = await createCdpBridgeServer({ upstreamUrl: 'extension', port, extensionSecret: readPair().secret });
    profile = fs.mkdtempSync(path.join(os.tmpdir(), 'turbo-old-'));
    owner = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true, args: [`--disable-extensions-except=${dir}`, `--load-extension=${dir}`] });
    await owner.pages()[0].goto(`${base}/owner`);
    for (let i = 0; i < 200 && !(await probeBridge(port))?.upstreamConnected; i++) await new Promise((r) => setTimeout(r, 100));
    worker = owner.serviceWorkers()[0] || await owner.waitForEvent('serviceworker');
    manager = new BrowserManager({ cdpUrl: bridge.bridgeHttpUrl, mode: 'cdp' });
    await manager.ensureReady();
    manager._bridgePortUsed = port;
  });
  after(async () => {
    web?.close();
    await manager?.close?.().catch(() => {});
    await bridge?.close().catch(() => {});
    await Promise.race([owner?.close().catch(() => {}), new Promise((r) => setTimeout(r, 20000))]);
    try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 }); } catch { /* Chrome may still be closing */ }
  });

  it('the worker reports its own version, and one that does not is outdated', async () => {
    const { version } = JSON.parse(fs.readFileSync(new URL('../extension/manifest.json', import.meta.url), 'utf8'));
    assert.equal(await worker.evaluate(() => CODE), version, 'CODE in background.js equals the manifest version');
    assert.equal(isOutdated({ version, code: version }), false);
    assert.equal(isOutdated({ version }), true);
  });

  const closeMine = async (path) => {
    const opened = await manager.tabsBatch([{ action: 'open', url: `${base}${path}` }]);
    const id = opened.results[0].tabId;
    const r = (await manager.tabsBatch([{ action: 'close', mine: true }])).results[0];
    assert.deepEqual(r.closed, [id]);
    for (let i = 0; i < 30 && owner.pages().some((p) => p.url().endsWith(path)); i++) await new Promise((done) => setTimeout(done, 100));
    assert.ok(!owner.pages().some((p) => p.url().endsWith(path)), 'the tab is gone');
    assert.ok(owner.pages().some((p) => p.url().endsWith('/owner')), 'the owner\'s tab stays');
  };
  it('close mine:true closes the own tab through the group', () => closeMine('/new'));
  it('close mine:true also closes it when the worker knows no groups', async () => {
    await worker.evaluate(() => { delete ops.tidy; delete ops.group; });
    await closeMine('/old');
  });
});
