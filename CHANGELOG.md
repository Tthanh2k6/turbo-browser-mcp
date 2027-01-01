# Changelog

## Unreleased

Working in the owner's Chrome while it stays in the background
- Windows: Chrome runs the pages of a covered window at idle priority. On a busy computer calls then got no answer for 15 s and new tabs never finished opening. The bridge gives the pages of the Chrome in use normal priority while an agent works (`TURBO_BROWSER_AWAKE=false` turns it off). Raising the window is now opt-in (`TURBO_BROWSER_RAISE_WINDOW=true`), and through the extension new tabs open in the background.
- The page an agent works in gets a glowing edge (`TURBO_BROWSER_GLOW=false` turns it off). It has no pointer events and is taken off for `capture_page`. It stays between calls and goes when the agent closes its tabs or after three quiet minutes.
- Extension 0.1.3: tabs an agent opens go into one tab group shared by every agent and session (found again by name after a restart, duplicates merged). `✅ Turbo` waits; `⏳ Turbo` works, and the extension draws the glowing edge around the tabs in use. Working lasts through the pauses between calls and ends when the agent closes its tabs, when `scripts/idle.mjs` runs (a Claude Code `Stop` hook), or after ten quiet minutes. Closing the work leaves one empty tab that keeps the group. New permission: `tabGroups`.
- Extension 0.1.6: the group no longer shows `✅ Turbo` while an agent is still at work. `scripts/idle.mjs` runs at the end of any session's turn, also when another session is in the middle of a long command. The extension now waits until no command is unanswered in the tabs in use and nothing happened there for 20 s. The server reports a running tool call every 10 s, which covers waits that send no command. Closing the own tabs (`mine:true`) still shows `✅ Turbo` at once.
- Extension 0.1.7: after an update Chrome could keep running the old worker under the new manifest. Tab groups were then missing, and `close` with `mine:true` reported success without closing anything. The worker now reports the version of its own code, the bridge asks an old one to reload, and until then own tabs are closed one by one.
- A link that opens a new tab from an agent's background tab is tied to that tab again. Chrome named the tab the owner was looking at as the opener, so the agent never heard of the new one.
- Agents are told the rules for that group: the server instructions ask every client to leave it alone and to close its own tabs before the final answer, the bundled skill has the full list, and the Claude Code plugin brings the `Stop` and `SessionEnd` hooks that run `scripts/idle.mjs`.
- `tabs_batch` marks tabs the server opened with `mine:true`; `{action:"close", mine:true, keep:[ids]}` closes them all and leaves an empty tab when the window would close.
- The extension could dial a port nobody listened on: a test run without its own state folder had rewritten `pair.json`. The bridge repairs the port, and such a run is refused.

Lost connections through the Chrome extension
- Chrome stops an extension worker that does not answer its ping, for example while its process is frozen. Every client then lost its tabs. The extension (0.1.1) now keeps a debugger on its own worker while it controls tabs, which stops Chrome from doing that.
- A restarted worker could not attach to the tabs its predecessor had left attached ("Another debugger is already attached"): tab lists came back empty and new tabs failed with `reading '_page'`. It now lets go of them first.
- An event that arrived in the same packet as a reply overtook it on the way to the client. Playwright then lost the page's script context, and a healthy tab was reported as `page main world is blocked`.
- A new tab that answers slowly is no longer left out while the client is opening it.
- A tool call that loses the connection fails with a message that says so, instead of returning an empty result. The next call waits up to 60 s for the extension and gets the same tabs back under the same `tabId`.
- The bridge daemon writes `bridge-<port>.log` in the state folder: which side closed, close code, reason, events per second, unsent bytes, and whether Chrome had stopped the worker. 1 MB, one older file kept, no page queries or tokens.
- After an update the bridge refreshes the installed copy of the extension and asks it to reload itself.

## 0.7.8 (2026-12-10)

Install as a plugin
- Claude Code plugin and marketplace (`.claude-plugin/`): `/plugin marketplace add Tthanh2k6/turbo-browser-mcp`, then `/plugin install turbo-browser@turbo-browser` adds the server and the usage skill. Gemini CLI extension (`gemini-extension.json`): `gemini extensions install https://github.com/Tthanh2k6/turbo-browser-mcp`. A test keeps both manifest versions equal to `package.json`.

Attaching to the owner's Chrome when its window is in the background
- Opening a tab waits at most 8 s (`TURBO_BROWSER_NEW_PAGE_MS`), raises the owner's Chrome window once on Windows and waits 12 s more, then fails with a reason; a tab that shows up after that is closed. Before, `tabs_batch open` could hang forever when Chrome sat behind other windows.
- Every tool call has an overall deadline (`TURBO_BROWSER_TOOL_TIMEOUT_MS`, default 180 s; `wait_for_human` keeps its own), so an agent gets an error instead of waiting forever.
- The bridge probes every existing page with a short `Runtime.evaluate` (`TURBO_BROWSER_PROBE_MS`, default 1.5 s) before announcing it. A tab that does not answer (window behind other windows on Windows, a frozen tab) gets a non-intrusive wake (`Page.setWebLifecycleState active`, restore a minimized window; `Page.bringToFront` only with `TURBO_BROWSER_WAKE_FOCUS=true`), and if it still does not answer it is left out and retried every 4 s. Before, one silent tab blocked Playwright's `connectOverCDP` until it timed out and the server fell back to a signed-out headless browser.
- Extension service workers are no longer attached for clients (`TURBO_BROWSER_ATTACH_EXTENSION_WORKERS=true` restores it); they often never answer.
- A running bridge reached through its http URL (from `getRunningBridgeInfo`) now counts as the bridge: an attach failure there is reported with the silent tab URLs and never replaced by a signed-out launch browser.
- On Windows, when tabs are silent, the server raises the owner's Chrome window once (no tab switch). `TURBO_BROWSER_RAISE_WINDOW=false` turns it off.
- `/json/version` lists `stuckTargets`. New `/json/probe` and `checkBridgeHealth(..., { deep: true })`: a bridge whose browser or `Target.attachToTarget` no longer answers is `sessions-stuck` and gets restarted; a tab that attaches but runs no JavaScript is reported as `pageNotResponding`, not a broken bridge.

Closing tabs
- The last-tab guard now counts tabs the bridge left out because they do not answer. Before, with a stuck tab in the background, closing the last visible tab was refused even though Chrome would stay open, and agents had to pass `force:true`.

Package
- `homepage` (the new landing page, https://tthanh2k6.github.io/turbo-browser-mcp/), `repository` and `bugs` fields in package.json.

## 0.7.7 (2026-12-06)

Security and Windows fixes
- `--launch-chrome` on Windows now starts Chrome through `powershell -EncodedCommand` (the same path the bridge daemon uses). Profile paths with spaces such as `C:\Users\<name with space>\.turbo-browser-mcp\chrome-profile` are no longer split, and `&`, `|`, `%VAR%` or `^` in the Chrome path or `--user-data-dir` can no longer run cmd.exe commands. Arguments are quoted with CreateProcess rules (trailing backslashes doubled) and a failed `Win32_Process.Create` falls back to a direct spawn.
- `--trace` masks form values when a field's `name`, `label`, `type`, `selector`, `keys`, `ref`, `id`, `key`, `placeholder` or `autocomplete` points at a password, token, secret, auth, cookie, session, OTP or card code (`fields[].value`, `values`, `option`, `text`). Credential-named keys now mask arrays and objects too (`cookies: [...]`), as do `network_session` storage `items`. `$secret:NAME` placeholders stay visible.
- `--doctor` and `--bridge` output always mask the bridge `?token=...`, even with `--no-redact-url-params`.
- Upload and drop paths (`act_fast` `upload`/`drop`, `smart_fill_form` `file`/`files`) go through `resolveSafePath`: allowed roots are `TURBO_BROWSER_SAVE_ROOT` (or the working directory), the OS temp folder and the new `TURBO_BROWSER_UPLOAD_ROOT`. Symlink escapes and credential files (`~/.ssh/*`, `id_rsa`, `*.pem`, `.env`, `.npmrc`, `.git-credentials`, Chrome `Login Data`/`Cookies`, `~/.turbo-browser-mcp`) are refused, so a page cannot talk the agent into uploading them.

## 0.7.6 (2026-12-03)

Structured extraction and flight tracing
- `extract_clean_text` and `batch_actions` `extract` add `format: "structured"` to read `application/ld+json` (JSON-LD), `__NEXT_DATA__` (`page`, `query`, `pageProps`), `__NUXT_DATA__` / `window.__NUXT__`, `window.__INITIAL_STATE__` / `__APOLLO_STATE__`, and OpenGraph/Twitter/canonical `<meta>` tags with zero CSS selectors (204 tokens vs 1,925 HTML / 1,539 ARIA on a product fixture, 17 ms).
- Added opt-in MCP Flight Recorder (`--trace <file.jsonl>` / `TURBO_BROWSER_TRACE_PATH`): logs per-call `ts`, `tool`, `ok`, `durationMs`, `responseChars`, and redacted arguments to JSONL with zero extra schema tokens, confined to `TURBO_BROWSER_SAVE_ROOT`.
- Added `llms.txt` to the repo and npm package for agent-friendly discovery.

## 0.7.5 (2026-11-26)

Tabs and focus
- Background tabs (`activate: false`) and `--no-focus` (`TURBO_BROWSER_NO_FOCUS`) automatically enable `Emulation.setFocusEmulationEnabled({ enabled: true })` so background pages report `document.hasFocus() === true` and keep rendering.

Redaction
- `--redact-url-params` (`TURBO_BROWSER_REDACT_URL_PARAMS`) masks sensitive URL query and hash parameters (`access_token`, `id_token`, `refresh_token`, `code`, `api_key`, `apikey`, `token`, `secret` by default, or a custom comma-separated list) as `<redacted>` across `inspect_compact`, `tabs_batch`, and `page_diagnostics`. Pass `--no-redact-url-params` or `off` to disable.

Screenshots and registry
- `capture_page` adds server-side `maxWidth` downscaling and `format: "webp" | "jpeg" | "png"` with `quality`.
- Added `mcpName` (`io.github.Tthanh2k6/turbo-browser-mcp`) in `package.json` and updated `server.json` for the Official MCP Registry.

## 0.7.4 (2026-11-26)

Schema and comboboxes
- Trimmed the 11-tool schema to 2,440 tokens and the 6-tool `--tools core` schema to 1,731 tokens (`tiktoken` `o200k_base`) while keeping critical parameter cues.
- `smart_fill_form` fills portaled and virtualized comboboxes (Radix UI / `cmdk`, MUI Autocomplete, Headless UI Combobox, `react-select`, and scrollable `role="listbox"` menus) in one call.

Extraction and pagination
- `batch_actions` `collect` supports multi-page pagination via `nextText` or `nextSelector` with `maxPages`, stopping when the next control is missing or disabled.
- `extract_clean_text` and `batch_actions` `collect` support `format: "table_json"` to parse HTML tables into JSON arrays of row objects.

Actions and connection
- `act_fast` suppresses false `possibleSubmit` warnings on reply and edit buttons that only open an inline editor form, while keeping `possibleSubmit: true` on comment submission POSTs.
- `--mode auto` probes hanging `DevToolsActivePort` WebSocket handshakes and sets `cdpPendingApproval: true` when Chrome 136+ is waiting on the "Allow remote debugging" prompt.
- Added `.gitattributes` enforcing `* text=auto eol=lf`.

## 0.7.3 (2026-11-25)

Snapshots
- `inspect_compact` displays the selected value (`val="..."`) on non-input ARIA comboboxes and `aria-haspopup="listbox"` triggers when it differs from the label, and shows attached filenames on `<input type="file">`.
- `tabs_batch` supports `returnSnapshot: true` (with `snapshotMode`, `snapshotMaxChars`, and `snapshotQuery`).
- When `returnSnapshot: true` lands on a receipt or confirmation page with zero interactive elements (or fewer than two buttons after an allowed submit), the response includes `pageText` automatically.

Actions and waiting
- `act_fast` and `batch_actions` resolve targets by `label` when `ref`, `selector`, and `text` are omitted.
- `batch_actions` `wait` with `textNew` compares against the pre-step baseline so synchronous DOM updates do not time out.
- `expect.textNew` and `wait` with `textNew` ignore text already typed inside `<input>`, `<textarea>`, and `[contenteditable]` editors.
- `batch_actions` `navigate` allows `about:blank`.

Connection
- When `--mode auto` falls back from CDP to a local browser, `"degraded": "headless-fallback"` persists across turns after the one-time `connectionNote` is consumed.

## 0.7.2 (2026-11-20)

Refs
- Cloned fields reject stale refs when swapped inside an unchanged group, and WeakMap owner IDs on enclosing groups and clone containers keep distinct sections separate across reorders (thanks to Renhua Wei / `@dafili` for the [review thread](https://dev.to/tthanh2k6/building-a-faster-playwright-mcp-server-compact-dom-deltas-1-turn-form-filling-and-submit-guards-2o2p#comment-3l9pn)).
- Live counters in field labels, placeholders, and titles stay masked, and accesskey hints appended to `title` after load (`[f]` to `[alt-f]` on Wikipedia) stay ignored in field fingerprints.
- Adding or removing a cloned row keeps refs to untouched clones valid and returns `note: "clone group for <ref> changed size (3 -> 2)"`; swaps inside an unchanged group still fail.

Snapshots
- `inspect_compact` adds `Loading frames: f1,...` to its header when an iframe has no fields yet because its document is still loading.
- Nearby label lookup skips `<script>`, `<style>`, and hidden siblings so an unlabeled input never picks up script source as its label.
- `screenshot` falls back after a short font wait and reports `fontsPending: true` when webfonts keep loading.

Actions
- `act_fast` `select` accepts `option` (matching `smart_fill_form`) and points ARIA comboboxes to `smart_fill_form` instead of failing inside Playwright.
- Actions that open a popup return the registered tab ID as `newTab`.
- Job-link tracking and editor telemetry POSTs do not trigger `possibleSubmit`, while real form submissions still report it.

Tabs and isolation
- Background tool targets keep rendering without activating or changing other tabs.
- `TURBO_BROWSER_ISOLATE_HOSTS` opens matching hosts in isolated browser contexts.
- Closing a tab in an isolated context succeeds when the default context still has one tab left.

## 0.7.1 (2026-11-18)

Fixes found while using the server on real sites (Gmail, LinkedIn job pages, an ATS form).

Refs
- A ref fails with a clear error after a cross-document navigation instead of resolving on the new page.
- A ref remembers a short text fingerprint, so a virtualized list that reuses the node for another row is refused instead of clicked.
- Form fields keep an identity fingerprint (tag, type, name, id, aria-label, placeholder, role, label text). A recycled input that now belongs to another field is refused. Values never count.

Snapshots
- `inspect_compact` applies `query` inside `selector`.
- `query` matches table/grid rows (`role="row"`) by their whole text, so mail-list rows can be found.
- With a popup or modal open, a `query` still searches the page behind it and marks those lines `[behind popup]`.
- A field whose name or id is generated (UUID, long hex, `:r6:`) is labelled by the question text next to it.
- Links inside an editable area get their own text as the label.

Actions
- `check` on a visually hidden checkbox clicks its label or visible wrapper and verifies the state changed.
- `possibleSubmit` no longer fires for Gmail's background RPCs (presence, suggestions, people lookups) or its sync call. A real send is still reported.
- Page-view and analytics beacons, ping requests and ad beacons are not `possibleSubmit`.

Tabs and text
- `tabs_batch` `navigate` on another tab no longer makes it the default tab unless `activate: true`.
- `extract_clean_text`: on a small `maxChars` the URL/title header shrinks so most of the budget is content. The total still stays within `maxChars`.

## 0.7.0

See the GitHub release.
