// Round 30: Chrome shows one "Allow remote debugging?" prompt per connection, so however many servers want in and however
// late the owner clicks, Chrome must see exactly one connection. A proxy in front of a headless Chromium plays the prompt:
// it counts the connections and lets none through until allow() is called.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import { after, before, beforeEach, describe, it } from 'node:test';
import { BrowserManager } from '../src/browser-manager.mjs';
import { bridgeWaitPath, ensureCdpBridgeDaemon, probeBridge, readBridgeToken, stopBridge, watchForChrome } from '../src/cdp-bridge.mjs';
import { loadPlaywright, resolveChromiumExecutable } from '../src/playwright-loader.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  s.once('error', reject);
});
async function until(fn, ms = 40000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(100); }
  return null;
}

describe('round 30: one Allow prompt', () => {
  let up, cdp, wsPath, ask, port, ws;
  const open = [];

  /** A port that behaves like Chrome with the prompt on screen. Only websocket upgrades count as prompts. */
  async function prompt() {
    const held = []; const o = { prompts: 0, allowed: false, denied: false };
    const server = net.createServer((sock) => {
      sock.on('error', () => {});
      sock.once('data', (first) => {
        if (!/upgrade: websocket/i.test(first.toString('latin1'))) { sock.destroy(); return; }
        o.prompts++;
        if (o.denied === 'close') { sock.end(); return; }
        if (o.denied) { sock.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n'); return; }
        const go = () => {
          const t = net.connect(cdp, '127.0.0.1', () => { t.write(first); sock.pipe(t); t.pipe(sock); });
          t.on('error', () => sock.destroy()); sock.on('close', () => t.destroy());
        };
        if (o.allowed) go(); else held.push(go);
      });
    });
    o.port = await new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
    o.allow = () => { o.allowed = true; held.splice(0).forEach((g) => g()); };
    o.close = () => new Promise((r) => { server.close(r); server.closeAllConnections?.(); setTimeout(r, 300); });
    open.push(o);
    return o;
  }

  before(async () => {
    const { chromium } = await loadPlaywright();
    cdp = await freePort();
    up = await chromium.launch({ headless: true, ...resolveChromiumExecutable(chromium, true), args: [`--remote-debugging-port=${cdp}`] });
    wsPath = new URL((await (await fetch(`http://127.0.0.1:${cdp}/json/version`)).json()).webSocketDebuggerUrl).pathname;
  });
  beforeEach(async () => {
    ask = await prompt(); port = await freePort(); ws = `ws://127.0.0.1:${ask.port}${wsPath}`;
  });
  after(async () => {
    for (const o of open) await o.close();
    await up?.close().catch(() => {});
  });

  it('three servers that start together cause one prompt and share the bridge', async () => {
    const all = [1, 2, 3].map(() => ensureCdpBridgeDaemon(ws, { bridgePort: port, timeoutMs: 60000 }));
    try {
      await until(() => ask.prompts);
      await sleep(2500);
      assert.equal(ask.prompts, 1);
      ask.allow();
      const urls = await Promise.all(all);
      assert.ok(urls.every((u) => u && u === urls[0]), String(urls));
      assert.equal(ask.prompts, 1);
      assert.equal(fs.existsSync(bridgeWaitPath(port)), false, 'nothing left waiting');
    } finally { await stopBridge(port); }
  });

  it('a click that comes after the first call gave up still counts, and no new prompt appears in between', async () => {
    const notes = [];
    try {
      assert.equal(await ensureCdpBridgeDaemon(ws, { bridgePort: port, timeoutMs: 2500, onNote: (n) => notes.push(n) }), null);
      const token = readBridgeToken(port);
      assert.equal(await ensureCdpBridgeDaemon(ws, { bridgePort: port, timeoutMs: 1500, onNote: (n) => notes.push(n) }), null);
      assert.equal(ask.prompts, 1);
      assert.equal(readBridgeToken(port), token, 'the waiting bridge keeps its token');
      assert.ok(notes.every((n) => /did not start/.test(n)), notes.join('|'));
      ask.allow();
      const late = await until(() => probeBridge(port));
      assert.equal(late?.upstreamConnected, true);
      assert.ok(await ensureCdpBridgeDaemon(ws, { bridgePort: port, timeoutMs: 5000 }));
      assert.equal(ask.prompts, 1);
    } finally { await stopBridge(port); }
  });

  for (const how of ['403', 'close']) it(`a refused prompt (${how}) is not asked again by itself, only when forced`, async () => {
    ask.denied = how;
    const notes = [];
    assert.equal(await ensureCdpBridgeDaemon(ws, { bridgePort: port, timeoutMs: 25000, onNote: (n) => notes.push(n) }), null);
    assert.equal(await ensureCdpBridgeDaemon(ws, { bridgePort: port, timeoutMs: 25000, onNote: (n) => notes.push(n) }), null);
    assert.equal(ask.prompts, 1);
    assert.match(notes.at(-1), /refused/);
    ask.denied = false; ask.allow();
    try {
      assert.ok(await ensureCdpBridgeDaemon(ws, { bridgePort: port, timeoutMs: 10000, force: true }));
      assert.equal(ask.prompts, 2);
    } finally { await stopBridge(port); }
  });

  it('a waiting bridge that was killed does not block the next one', async () => {
    assert.equal(await ensureCdpBridgeDaemon(ws, { bridgePort: port, timeoutMs: 2500 }), null);
    process.kill(JSON.parse(fs.readFileSync(bridgeWaitPath(port), 'utf8')).pid);
    ask.allow();
    try {
      assert.ok(await ensureCdpBridgeDaemon(ws, { bridgePort: port, timeoutMs: 10000 }));
    } finally { await stopBridge(port); }
  });

  it('a server whose call times out does not knock on Chrome a second time', async () => {
    const m = new BrowserManager({ mode: 'auto', cdpUrl: ws, headless: true, useBridge: true, bridgePort: port, cdpAutoTimeoutMs: 2000 });
    try {
      await m.ensureReady();
      assert.equal(m.connectionType, 'launch');
      assert.equal(ask.prompts, 1);
    } finally {
      await m.close?.().catch(() => {});
      ask.allow();
      await until(() => probeBridge(port)); await stopBridge(port);
    }
  });

  it('the watcher asks once per Chrome start, and once more after a new start', async () => {
    let now = null; const stop = new AbortController();
    const done = watchForChrome({ bridgePort: port, everyMs: 150, settleMs: 0, endpoint: async () => now, signal: stop.signal });
    const second = await prompt();
    try {
      await sleep(600); assert.equal(ask.prompts, 0);
      now = ws; await until(() => ask.prompts); await sleep(1500);
      assert.equal(ask.prompts, 1);
      ask.allow(); assert.ok(await until(async () => (await probeBridge(port))?.upstreamConnected));
      second.allow(); now = `ws://127.0.0.1:${second.port}${wsPath}`;
      assert.ok(await until(async () => (await probeBridge(port))?.upstreamUrl === now));
      assert.deepEqual([ask.prompts, second.prompts], [1, 1]);
    } finally { stop.abort(); await done; await stopBridge(port); }
  });
});
