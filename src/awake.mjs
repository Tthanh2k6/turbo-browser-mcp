// Windows only. While its window is behind others, Chrome runs every page (and the extension's worker) at idle priority.
// On a busy computer they then get no time at all: a call that takes 26 ms had no answer after 15 s, and new tabs never
// finished opening, until somebody brought the window to the front. While an agent works, a small helper gives the pages
// of that one Chrome normal priority again. Chrome sets its own value the next time the window is shown or covered.
import { spawn } from 'node:child_process';

// The browser is the parent of the process that owns the connection: the extension's end of the bridge, or the debugging port.
const script = (find) => `
$ErrorActionPreference = 'SilentlyContinue'
$owner = 0
for ($i = 0; $i -lt 20 -and -not $owner; $i++) { $owner = (${find} | Select-Object -First 1).OwningProcess; if (-not $owner) { Start-Sleep -Milliseconds 500 } }
if (-not $owner) { exit }
$p = Get-CimInstance Win32_Process -Filter "ProcessId=$owner"
$browser = if ($p.CommandLine -match '--type=') { $p.ParentProcessId } else { $owner }
if (-not ((Get-CimInstance Win32_Process -Filter "ProcessId=$browser").Name -match '^(chrome|msedge|chromium|brave)')) { exit }
while ($true) {
  Get-CimInstance Win32_Process -Property ProcessId -Filter "ParentProcessId=$browser AND Priority<6" | ForEach-Object { (Get-Process -Id $_.ProcessId).PriorityClass = 'Normal' }
  if (-not (Get-Process -Id $browser)) { exit }
  Start-Sleep -Milliseconds 1500
}`;

/** Returns touch(): call it for every command an agent sends. The helper stops `idleMs` after the last one. */
export function keepAwake({ extensionPort = 0, upstreamUrl = '', idleMs = 60000, log = null, enabled } = {}) {
  const on = enabled ?? (process.platform === 'win32' && process.env.TURBO_BROWSER_AWAKE !== 'false' && !process.env.NODE_TEST_CONTEXT);
  const port = extensionPort || Number(/^wss?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)/.exec(upstreamUrl)?.[1]) || 0;
  let child = null, timer = null, failed = 0;
  const stop = () => { clearTimeout(timer); timer = null; const c = child; child = null; c?.kill(); };
  const touch = () => {
    if (!on || !port || failed > 3) return;
    if (!child) {
      const find = extensionPort
        ? `Get-NetTCPConnection -RemotePort ${port} -State Established | Where-Object { (Get-Process -Id $_.OwningProcess).ProcessName -match '^(chrome|msedge|chromium|brave)' }`
        : `Get-NetTCPConnection -LocalPort ${port} -State Listen`;
      const started = Date.now();
      const me = child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script(find), 'utf16le').toString('base64')],
        { stdio: 'ignore', windowsHide: true });
      me.on('error', () => { failed = 9; if (child === me) child = null; });
      me.on('exit', () => { if (child === me) { child = null; if (Date.now() - started < 30000) failed++; } });
      me.unref();
      log?.('keeping the pages of this Chrome awake while an agent works');
    }
    clearTimeout(timer);
    timer = setTimeout(stop, idleMs);
    timer.unref?.();
  };
  return Object.assign(touch, { stop, active: () => Boolean(child) });
}
