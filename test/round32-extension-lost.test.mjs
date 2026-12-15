// Round 32: Chrome stops the extension's worker in the middle of the work. On a busy computer that worker gets no CPU
// time, misses Chrome's ping and is stopped; its tabs then stayed attached and could not be attached again.
// Chromium is started by hand here: a browser started by Playwright has a debugger on the worker, and Chrome never
// stops a worker that is being debugged.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { BrowserManager } from '../src/browser-manager.mjs';
import * as bridgeModule from '../src/cdp-bridge.mjs';
import { ExtensionUpstream, installExtension, readPair } from '../src/extension-upstream.mjs';
import { dispatchToolCall } from '../src/index.mjs';
import { loadPlaywright } from '../src/playwright-loader.mjs';

const { bridgeLogger, bridgeLogPath, createCdpBridgeServer, probeBridge } = bridgeModule;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});
async function until(fn, ms = 60000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(100); }
  return null;
}
const powershell = (script) => execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });

/** The renderers that run extension workers in the Chromium started with this pid. */
function workerPids(root) {
  if (process.platform === 'win32') {
    return powershell(`Get-CimInstance Win32_Process -Filter 'ParentProcessId=${root}' | Where-Object { $_.CommandLine -match '--extension-process' } | ForEach-Object { $_.ProcessId }`).trim().split(/\s+/).map(Number).filter(Boolean);
  }
  const rows = execFileSync('ps', ['-eo', 'pid=,ppid=,args='], { encoding: 'utf8' }).split('\n').map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l)).filter(Boolean);
  const family = new Set([root]);
  for (let n = 0; n !== family.size;) { n = family.size; for (const [, pid, ppid] of rows) if (family.has(Number(ppid))) family.add(Number(pid)); }
  return rows.filter(([, pid, , args]) => family.has(Number(pid)) && args.includes('--extension-process')).map(([, pid]) => Number(pid));
}
function freeze(pids, on) {
  if (process.platform !== 'win32') { for (const p of pids) try { process.kill(p, on ? 'SIGSTOP' : 'SIGCONT'); } catch { /* gone */ } return; }
  powershell("Add-Type -Name N -Namespace W -MemberDefinition '[DllImport(\"ntdll.dll\")] public static extern int NtSuspendProcess(IntPtr h); [DllImport(\"ntdll.dll\")] public static extern int NtResumeProcess(IntPtr h);'; " +
    `foreach ($p in ${pids.join(',')}) { $g = Get-Process -Id $p -ErrorAction SilentlyContinue; if ($g) { [void][W.N]::${on ? 'NtSuspendProcess' : 'NtResumeProcess'}($g.Handle) } }`);
}

describe('round 32: the extension worker is stopped', { timeout: 400000 }, () => {
  let bridge, port, web, base, profile, owner, manager;
  const log = [];
  const call = (name, args) => dispatchToolCall(manager, name, args);
  const tabs = async (operations) => JSON.parse((await call('tabs_batch', { operations })).text);
  const connected = () => until(async () => (await probeBridge(port))?.upstreamConnected);

  before(async () => {
    const { chromium } = await loadPlaywright();
    web = http.createServer((req, res) => { res.setHeader('content-type', 'text/html'); res.end(`<title>plain ${req.url}</title><input id=q>`); });
    await new Promise((r) => web.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${web.address().port}`;
    port = await freePort();
    const dir = installExtension(port);
    const file = bridgeLogger?.(port);
    bridge = await createCdpBridgeServer({ upstreamUrl: 'extension', port, extensionSecret: readPair().secret, log: (m) => { log.push(m); file?.(m); if (process.env.DBG) console.log(new Date().toISOString(), m); } });
    profile = fs.mkdtempSync(path.join(os.tmpdir(), 'turbo-ext-'));
    owner = spawn(chromium.executablePath(), [
      '--headless=new', `--user-data-dir=${profile}`, `--disable-extensions-except=${dir}`, `--load-extension=${dir}`,
      '--no-first-run', ...(process.platform === 'linux' ? ['--no-sandbox'] : []), 'about:blank',
    ], { stdio: 'ignore' });
    assert.ok(await connected(), 'the extension connects');
    manager = new BrowserManager({ mode: 'cdp', cdpUrl: bridge.bridgeHttpUrl });
  });
  after(async () => {
    await manager?.close().catch(() => {});
    await bridge?.close().catch(() => {});
    const gone = new Promise((r) => owner?.once('exit', r));
    owner?.kill();
    await Promise.race([gone, sleep(5000)]);
    web?.close();
    // Chromium's children can hold their files a moment longer than the browser itself.
    try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* left in the temp folder */ }
  });

  it('a worker that gets no CPU time for over a minute keeps the connection', async () => {
    const { results: [{ tabId }] } = await tabs([{ action: 'open', url: `${base}/frozen` }]);
    await sleep(1000);
    const pids = workerPids(owner.pid);
    assert.ok(pids.length, 'found the extension process');
    freeze(pids, true);
    try { await sleep(75000); } finally { freeze(pids, false); }
    const r = await call('evaluate_js', { tabId, expression: 'document.title' });
    assert.match(r.text, /plain \/frozen/);
    assert.deepEqual(log.filter((l) => /connection closed/.test(l)), []);
    assert.ok(log.some((l) => /extension silent for \d+ s/.test(l)), 'the log says that the extension went quiet');
  });

  it('a stopped worker: the running call says what happened, the next one works in the same tab', async () => {
    const { results: [{ tabId }, other] } = await tabs([{ action: 'open', url: `${base}/kept` }, { action: 'open', url: `${base}/kept`, activate: false }]);
    await call('evaluate_js', { tabId, expression: 'window.mark = "first"; 1' });
    await call('evaluate_js', { tabId: other.tabId, expression: 'window.mark = "second"; 1' });
    const running = call('batch_actions', { tabId, steps: [{ action: 'wait', ms: 15000 }] }).then((r) => r, (e) => e);
    await sleep(1500);
    for (const pid of workerPids(owner.pid)) process.kill(pid);
    const err = await running;
    assert.ok(err instanceof Error, `the call must fail, got ${JSON.stringify(err)}`);
    assert.match(err.message, /connection to Chrome was lost/);
    // No waiting here: the tool waits for the extension to come back.
    const first = await call('evaluate_js', { tabId, expression: 'window.mark' });
    assert.match(first.text, /first/);
    assert.match(first.text, /connection to Chrome was lost and is back/);
    assert.match((await call('evaluate_js', { tabId: other.tabId, expression: 'window.mark' })).text, /second/);
    const nav = await tabs([{ action: 'navigate', tabId, url: `${base}/again` }]);
    assert.equal(nav.connectionType, 'cdp');
    assert.equal(nav.results[0].title, 'plain /again');
    const opened = await tabs([{ action: 'open', url: `${base}/new` }]);
    assert.equal(opened.results[0].title, 'plain /new');
    assert.ok(!([tabId, other.tabId].includes(opened.results[0].tabId)));
  });

  it('navigate and open do not look successful when the connection breaks under them', async () => {
    for (const action of ['navigate', 'open']) {
      const slow = http.createServer(() => {});       // never answers
      await new Promise((r) => slow.listen(0, '127.0.0.1', r));
      const running = tabs([{ action, url: `http://127.0.0.1:${slow.address().port}/`, timeoutMs: 30000 }]).then((r) => r, (e) => e);
      await sleep(2500);
      for (const pid of workerPids(owner.pid)) process.kill(pid);
      const err = await running;
      slow.closeAllConnections(); slow.close();
      assert.ok(err instanceof Error, `${action} must fail, got ${JSON.stringify(err)}`);
      assert.match(err.message, /connection to Chrome was lost/);
      assert.doesNotMatch(err.message, /_page/);
      assert.equal((await tabs([{ action: 'list' }])).connectionType, 'cdp');
    }
  });

  it('the log file tells when, which side, why and how busy', () => {
    const text = fs.readFileSync(bridgeLogPath(port), 'utf8');
    const line = text.split('\n').find((l) => /extension connection closed/.test(l));
    assert.match(line, /^\d{4}-\d\d-\d\dT[\d:.]+Z /);
    for (const key of ['by=', 'code=', 'eventsPerSecond=', 'unsentBytes=', 'unparsedBytes=']) assert.ok(line.includes(key), `${key} in ${line}`);
    assert.match(text, /awaySeconds=\d+ since="Chrome had stopped the worker/);
    assert.ok(!text.includes(readPair().secret) && !text.includes(bridge.token));
  });
});

describe('round 32: a new tab on a slow computer', { timeout: 120000 }, () => {
  it('is never left out for answering late', async () => {
    const { chromium } = await loadPlaywright();
    const old = process.env.TURBO_BROWSER_PROBE_MS;
    process.env.TURBO_BROWSER_PROBE_MS = '1';      // every answer is too late
    const port = await freePort();
    const dir = installExtension(port);
    const bridge = await createCdpBridgeServer({ upstreamUrl: 'extension', port, extensionSecret: readPair().secret });
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'turbo-ext-'));
    const owner = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true, args: [`--disable-extensions-except=${dir}`, `--load-extension=${dir}`] });
    try {
      assert.ok(await until(async () => (await probeBridge(port))?.upstreamConnected));
      const b = await chromium.connectOverCDP(bridge.bridgeHttpUrl, { timeout: 30000 });
      for (let i = 0; i < 5; i++) assert.equal(await (await b.contexts()[0].newPage()).evaluate(() => 1 + 1), 2);
      await b.close();
    } finally {
      if (old === undefined) delete process.env.TURBO_BROWSER_PROBE_MS; else process.env.TURBO_BROWSER_PROBE_MS = old;
      await owner.close().catch(() => {});
      await bridge.close().catch(() => {});
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });
});

describe('round 32: order of messages', () => {
  it('an event that arrives together with a reply does not overtake it', async () => {
    const ws = { send(text) { asked.push(JSON.parse(text)); }, close() {} };
    const asked = [], out = [];
    const up = new ExtensionUpstream(ws, { userAgent: 'Chrome/1' });
    up.onMessage = (t) => out.push(JSON.parse(t));
    const answer = async (result) => { await sleep(5); ws.onMessage(JSON.stringify({ id: asked.at(-1).id, result })); await sleep(5); };
    up.send(JSON.stringify({ id: 1, method: 'Target.getTargets' }));
    await answer([{ targetId: 'T', tabId: 7, url: 'https://a.example/', title: 'a' }]);
    up.send(JSON.stringify({ id: 2, method: 'Target.attachToTarget', params: { targetId: 'T' } }));
    await answer({});
    const sessionId = out.at(-1).result.sessionId;
    up.send(JSON.stringify({ id: 3, sessionId, method: 'Runtime.enable' }));
    await answer({});
    up.send(JSON.stringify({ id: 4, sessionId, method: 'Page.getFrameTree' }));
    await sleep(5);
    out.length = 0;
    // Same tick, as when both are in one packet.
    ws.onMessage(JSON.stringify({ id: asked.at(-1).id, result: { frameTree: {} } }));
    ws.onMessage(JSON.stringify({ ev: 'cdp', tabId: 7, method: 'Runtime.executionContextCreated', params: { context: { id: 1 } } }));
    await sleep(20);
    assert.deepEqual(out.map((m) => m.id ?? m.method), [4, 'Runtime.executionContextCreated']);
  });
});
