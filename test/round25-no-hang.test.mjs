// Round 25b: tool calls end. A new tab whose renderer never finishes (owner's Chrome behind other windows)
// fails with a reason instead of hanging, and every tool call has an overall deadline.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BrowserManager } from '../src/browser-manager.mjs';
import { dispatchToolCall } from '../src/index.mjs';

describe('round 25b: no endless waits', () => {
  it('a newPage that never returns fails after the wait and the late page is closed', async () => {
    process.env.TURBO_BROWSER_NEW_PAGE_MS = '150';
    try {
      const m = new BrowserManager({ mode: 'launch', headless: true });
      let resolveLate;
      let closed = false;
      const ctx = { newPage: () => new Promise((r) => { resolveLate = r; }) };
      const t0 = Date.now();
      await assert.rejects(m._newPageSafe(ctx), /did not finish opening a new tab/);
      assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
      resolveLate({ close: async () => { closed = true; } });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(closed, true, 'a page that arrives after giving up is closed');
    } finally {
      delete process.env.TURBO_BROWSER_NEW_PAGE_MS;
    }
  });

  it('a page that arrives within the wait is returned', async () => {
    const m = new BrowserManager({ mode: 'launch', headless: true });
    const page = { id: 1 };
    assert.equal(await m._newPageSafe({ newPage: async () => page }), page);
  });

  it('a tool call that never ends is abandoned at TURBO_BROWSER_TOOL_TIMEOUT_MS', async () => {
    process.env.TURBO_BROWSER_TOOL_TIMEOUT_MS = '300';
    try {
      const stuck = { tabs: new Map(), activeTabId: null, tabsBatch: () => new Promise(() => {}) };
      const t0 = Date.now();
      await assert.rejects(dispatchToolCall(stuck, 'tabs_batch', { operations: [{ action: 'list' }] }), /did not finish within 0 s|did not finish within/);
      assert.ok(Date.now() - t0 < 3000, `took ${Date.now() - t0} ms`);
    } finally {
      delete process.env.TURBO_BROWSER_TOOL_TIMEOUT_MS;
    }
  });
});
