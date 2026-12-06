import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { BrowserManager } from '../src/browser-manager.mjs';
import { buildWindowsChromeLaunchCommand, psSingleQuoted, quoteWindowsArg } from '../src/cdp-bridge.mjs';
import { actFast, resolveUploadPath } from '../src/dom-engine.mjs';
import { formatDoctorReport } from '../src/index.mjs';
import { sanitizeTraceArgs } from '../src/trace.mjs';

const ROOT_DIR = fileURLToPath(new URL('..', import.meta.url));
const decodePs = (command) => {
  const m = /-EncodedCommand ([A-Za-z0-9+/=]+)$/.exec(command);
  assert.ok(m, `command must end with -EncodedCommand <base64>: ${command}`);
  return Buffer.from(m[1], 'base64').toString('utf16le');
};

describe('v0.7.7 P0: --launch-chrome on Windows uses PowerShell -EncodedCommand', () => {
  it('keeps a profile path with spaces intact and hides it from cmd.exe', () => {
    const exe = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
    const dir = 'C:\\Users\\TRUNG THANH\\.turbo-browser-mcp\\chrome-profile';
    const { command, cmdLine, ps } = buildWindowsChromeLaunchCommand(exe, [
      '--remote-debugging-port=9222',
      `--user-data-dir=${dir}`,
      '--no-first-run',
    ]);
    // cmd.exe only sees the fixed prefix and base64: no space-split path, no &, %, quotes.
    assert.match(command, /^powershell -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand [A-Za-z0-9+/=]+$/);
    assert.ok(!command.includes('TRUNG'));
    assert.equal(decodePs(command), ps);
    assert.equal(cmdLine, `"${exe}" "--remote-debugging-port=9222" "--user-data-dir=${dir}" "--no-first-run"`);
    assert.ok(ps.includes(`CommandLine = '${cmdLine}'`));
    assert.match(ps, /if \(\$r\.ReturnValue -ne 0\) \{ exit 1 \}/);
  });

  it('neutralises cmd.exe metacharacters and PowerShell quotes in paths', () => {
    const evil = 'C:\\tmp\\a & calc.exe & %USERNAME% ^ | x\\O\'Brien\u2019s';
    const { command, ps } = buildWindowsChromeLaunchCommand('C:\\chrome.exe', [`--user-data-dir=${evil}`]);
    assert.ok(!/[&%^|']/.test(command.replace(/^powershell /, '')), 'no metacharacters reach cmd.exe');
    // Single quotes (straight and curly) are doubled inside the PowerShell literal.
    assert.ok(ps.includes("O''Brien\u2019\u2019s"));
    assert.equal(psSingleQuoted("it's"), "'it''s'");
  });

  it('doubles trailing backslashes and rejects embedded double quotes', () => {
    assert.equal(quoteWindowsArg('C:\\dir with space\\'), '"C:\\dir with space\\\\"');
    assert.equal(quoteWindowsArg('--flag'), '"--flag"');
    assert.throws(() => quoteWindowsArg('C:\\a" --evil "b'), /quote/);
    assert.throws(() => buildWindowsChromeLaunchCommand('C:\\chrome.exe', ['--x=a\nb']), /control character/);
  });
});

describe('v0.7.7 P1: --trace masks form values, cookies and storage', () => {
  it('masks fields[].value when name/label/type/selector/keys point at a credential', () => {
    const clean = sanitizeTraceArgs({
      fields: [
        { name: 'password', value: 'Hunter2!' },
        { label: 'API Token', value: 'tok_live_123' },
        { type: 'password', ref: 'e7', value: 'pw-by-type' },
        { selector: 'input[name=pwd]', values: ['a', 'b'] },
        { keys: ['Client secret'], value: 42 },
        { ref: 'e3', keys: 'Auth code', option: 'otp-999' },
        { name: 'email', value: 'alice@example.com' },
        { name: 'password', value: '$secret:SITE_PW' },
      ],
    });
    assert.equal(clean.fields[0].value, '<redacted>');
    assert.equal(clean.fields[1].value, '<redacted>');
    assert.equal(clean.fields[2].value, '<redacted>');
    assert.equal(clean.fields[2].ref, 'e7');
    assert.deepEqual(clean.fields[3].values, ['<redacted>', '<redacted>']);
    assert.equal(clean.fields[4].value, '<redacted>');
    assert.equal(clean.fields[5].option, '<redacted>');
    assert.equal(clean.fields[6].value, 'alice@example.com', 'non-sensitive fields stay readable');
    assert.equal(clean.fields[7].value, '$secret:SITE_PW', '$secret placeholders stay visible');
  });

  it('masks batch_actions type steps aimed at password inputs', () => {
    const clean = sanitizeTraceArgs({ steps: [{ action: 'type', selector: '#password', text: 'p@ss' }, { action: 'type', selector: '#q', text: 'shoes' }] });
    assert.equal(clean.steps[0].text, '<redacted>');
    assert.equal(clean.steps[1].text, 'shoes');
  });

  it('masks cookie arrays, storage items and auth objects, not only plain strings', () => {
    const clean = sanitizeTraceArgs({
      cookieAction: 'set',
      cookies: [{ name: 'sid', value: 'cookie-secret-1', domain: 'x.test', httpOnly: true }],
      storageAction: 'set',
      storageType: 'local',
      items: { authState: 'jwt-abc', theme: 'dark' },
      auth: { user: 'bob', pass: 'pw' },
    });
    const json = JSON.stringify(clean);
    for (const leaked of ['cookie-secret-1', 'jwt-abc', 'dark', 'bob', '"pw"']) {
      assert.ok(!json.includes(leaked), `trace leaked ${leaked}: ${json}`);
    }
    assert.equal(clean.cookies[0].value, '<redacted>');
    assert.equal(clean.cookies[0].httpOnly, true, 'booleans keep the shape debuggable');
    assert.equal(clean.items.authState, '<redacted>');
    assert.equal(clean.auth.pass, '<redacted>');
    assert.equal(clean.storageType, 'local');
  });
});

describe('v0.7.7 P1: --doctor never prints the bridge ?token=', () => {
  it('masks ?token= in cdpUrl/bridge URLs even with URL-param redaction off', () => {
    const prev = process.env.TURBO_BROWSER_REDACT_URL_PARAMS;
    process.env.TURBO_BROWSER_REDACT_URL_PARAMS = 'off';
    try {
      const out = formatDoctorReport(
        {
          cdpUrl: 'http://127.0.0.1:9224/?token=deadbeefcafe',
          bridge: { bridgeHttpUrl: 'http://127.0.0.1:9224?x=1&token=0123abcd', wsEndpoint: 'ws://127.0.0.1:9224/devtools/browser/x?token=ffee99' },
          playwrightLoaded: true,
        },
        '0.7.7'
      );
      for (const t of ['deadbeefcafe', '0123abcd', 'ffee99']) assert.ok(!out.includes(t), `doctor leaked ${t}: ${out}`);
      const parsed = JSON.parse(out);
      assert.equal(parsed.version, '0.7.7');
      assert.equal(parsed.cdpUrl, 'http://127.0.0.1:9224/?token=***');
      assert.equal(parsed.playwrightLoaded, true);
    } finally {
      if (prev === undefined) delete process.env.TURBO_BROWSER_REDACT_URL_PARAMS;
      else process.env.TURBO_BROWSER_REDACT_URL_PARAMS = prev;
    }
  });
});

describe('v0.7.7 P1: upload/drop paths go through resolveSafePath', () => {
  let tmpDir;
  let okFile;
  let sshKey;
  let envFile;
  let prevSaveRoot;
  let prevUploadRoot;
  let manager;

  before(() => {
    prevSaveRoot = process.env.TURBO_BROWSER_SAVE_ROOT;
    prevUploadRoot = process.env.TURBO_BROWSER_UPLOAD_ROOT;
    delete process.env.TURBO_BROWSER_SAVE_ROOT;
    delete process.env.TURBO_BROWSER_UPLOAD_ROOT;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tbm-v077-'));
    okFile = path.join(tmpDir, 'resume.txt');
    fs.writeFileSync(okFile, 'cv', 'utf8');
    fs.mkdirSync(path.join(tmpDir, '.ssh'));
    sshKey = path.join(tmpDir, '.ssh', 'id_rsa');
    fs.writeFileSync(sshKey, 'PRIVATE KEY', 'utf8');
    envFile = path.join(tmpDir, '.env');
    fs.writeFileSync(envFile, 'API_KEY=x', 'utf8');
  });

  after(async () => {
    await manager?.close().catch(() => {});
    if (prevSaveRoot === undefined) delete process.env.TURBO_BROWSER_SAVE_ROOT;
    else process.env.TURBO_BROWSER_SAVE_ROOT = prevSaveRoot;
    if (prevUploadRoot === undefined) delete process.env.TURBO_BROWSER_UPLOAD_ROOT;
    else process.env.TURBO_BROWSER_UPLOAD_ROOT = prevUploadRoot;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('allows files in os.tmpdir() and the working directory', () => {
    assert.equal(path.basename(resolveUploadPath(okFile)), 'resume.txt');
    assert.equal(path.basename(resolveUploadPath(path.join(ROOT_DIR, 'package.json'))), 'package.json');
    assert.equal(path.basename(resolveUploadPath('package.json')), 'package.json', 'relative paths resolve against cwd');
  });

  it('refuses credential files even inside an allowed root', () => {
    assert.throws(() => resolveUploadPath(sshKey), /credential file/);
    assert.throws(() => resolveUploadPath(envFile), /credential file/);
    assert.throws(() => resolveUploadPath(path.join(tmpDir, 'server.pem')), /credential file/);
    assert.throws(() => resolveUploadPath(path.join(tmpDir, 'Chrome', 'Default', 'Login Data')), /credential file/);
  });

  it('refuses paths outside SAVE_ROOT/cwd/tmp unless TURBO_BROWSER_UPLOAD_ROOT allows them', () => {
    const outside = path.join(path.parse(ROOT_DIR).root, 'tbm-v077-not-allowed', 'x.txt');
    assert.throws(() => resolveUploadPath(outside), /outside allowed root.*TURBO_BROWSER_UPLOAD_ROOT/);
    process.env.TURBO_BROWSER_UPLOAD_ROOT = path.dirname(outside);
    try {
      assert.equal(path.basename(resolveUploadPath(outside)), 'x.txt');
    } finally {
      delete process.env.TURBO_BROWSER_UPLOAD_ROOT;
    }
    assert.throws(() => resolveUploadPath(`${okFile}\0.png`), /null byte/);
  });

  it('act_fast upload/drop refuse ~/.ssh/id_rsa but still upload a temp file', async () => {
    manager = new BrowserManager({ mode: 'launch', headless: true });
    const { page } = await manager.getPage();
    await page.setContent('<input type="file" id="f"><div id="zone" style="width:120px;height:60px">drop</div>');

    await assert.rejects(() => actFast(page, { action: 'upload', selector: '#f', file: sshKey }), /credential file/);
    await assert.rejects(() => actFast(page, { action: 'drop', selector: '#zone', file: envFile }), /credential file/);
    assert.equal(await page.$eval('#f', (el) => el.files.length), 0);

    const res = await actFast(page, { action: 'upload', selector: '#f', file: okFile });
    assert.notEqual(res.ok, false, JSON.stringify(res));
    assert.equal(await page.$eval('#f', (el) => el.files[0]?.name), 'resume.txt');
  });
});
