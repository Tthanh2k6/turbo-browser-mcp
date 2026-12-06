# Codebase notes

## Element reference fingerprints

`src/dom-engine.mjs` stores fingerprints during `inspectCompact` and checks them
before acting on references. `computeElementFingerprintInBrowser` and the inline
`fingerprintOf` callbacks in `inspectCompact` and `smartFillForm` must stay identical;
`test/round22.test.mjs` checks their source parity.

Value controls use identity attributes and label text, excluding their current
value. Matching clones also include their position and group size so a same-size
swap is refused. Live counters are masked in descriptive text. A trailing title
shortcut such as `[f]` or `[alt-shift-f]` is excluded only when its key matches the
control's `accesskey`; this tolerates Wikipedia's hydration without ignoring the
rest of the title or unrelated bracketed text.

`test/night-19-11-wiki-search.test.mjs` uses local main/sticky search forms, hidden
title inputs, labels and shortcut hydration to verify inspect/evaluate/type/form
fill, meaningful identity changes, and clone swaps. Run `npm test` for the full
suite.

## Security boundaries (v0.7.7)

- `src/cdp-bridge.mjs` `launchUnattendedChrome` on Windows builds its command with
  `buildWindowsChromeLaunchCommand(executablePath, args)`: arguments are quoted by
  `quoteWindowsArg` (CreateProcess rules, trailing backslashes doubled, `"`/control
  characters rejected), wrapped by `psSingleQuoted` and sent as
  `powershell -EncodedCommand <base64 UTF-16LE>`. Never interpolate a path into an
  `execSync` string: cmd.exe would split on spaces and expand `&`/`%VAR%`.
- `src/trace.mjs` `sanitizeTraceArgs` masks whole subtrees under credential-named keys
  (`cookies`, `auth`...), the `items` map of storage calls, and `value`/`values`/`option`/`text`
  of any object whose `name`/`label`/`type`/`selector`/`keys`/`ref`/`id`/`key`/`placeholder`/`autocomplete`
  hints at a password, token, secret, auth, cookie, session or OTP. `$secret:NAME` stays visible.
- `src/index.mjs` `formatDoctorReport` runs `redactBridgeToken` before printing `--doctor`;
  `--bridge` output is also passed through `redactBridgeToken`.
- `src/dom-engine.mjs` `resolveUploadPath(path, purpose)` is the only way upload/drop paths
  reach a page (`performDropAction`, `smartFillForm` Pass 2, `executeSingleAction` `upload`).
  It calls `resolveSafePath(path, purpose, { extraRoots, hint })` with `os.tmpdir()` and
  `TURBO_BROWSER_UPLOAD_ROOT` added to the save roots, then refuses credential files
  (`.ssh`, `.aws`, `.gnupg`, `.turbo-browser-mcp`, `id_*`, `*.pem`/`*.key`, `.env*`, Chrome `Login Data`/`Cookies`).
- `test/v077.test.mjs` covers all four.

## 9. Documentation changelog

- 2026-11-19: Documented accesskey title normalization and the Wikipedia regression fixture.
- 2026-12-06: v0.7.7 security boundaries: EncodedCommand Chrome launch, trace field/cookie/storage masking, doctor token masking, `resolveUploadPath`.
