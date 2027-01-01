// The pair file once kept the random port of a test run, and the extension dialled a port nobody listened on for eleven days.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EXTENSION_PORT, extensionDir, installExtension, readPair, refreshExtension } from '../src/extension-upstream.mjs';

test('the bridge on the extension port repairs a pair file that names another port and keeps the secret', () => {
  installExtension(59609);
  const f = path.join(extensionDir(), 'pair.json');
  fs.writeFileSync(f, JSON.stringify({ ...readPair(), seen: true }));
  const { secret } = readPair();
  refreshExtension(EXTENSION_PORT);
  assert.deepEqual(readPair(), { port: EXTENSION_PORT, secret, seen: true });
});

test('a bridge on another port leaves the pair file alone', () => {
  installExtension(EXTENSION_PORT);
  refreshExtension(59610);
  assert.equal(readPair().port, EXTENSION_PORT);
});

test('a test run without its own home cannot touch the real pair file', () => {
  const home = process.env.TURBO_BROWSER_HOME;
  delete process.env.TURBO_BROWSER_HOME;
  try { assert.throws(() => installExtension(59611), /TURBO_BROWSER_HOME/); } finally { process.env.TURBO_BROWSER_HOME = home; }
});
