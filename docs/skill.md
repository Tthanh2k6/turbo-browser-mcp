---
name: turbo-browser
description: Use when driving a browser through the turbo-browser MCP tools (tabs_batch, inspect_compact, smart_fill_form, act_fast, batch_actions). Gives the low-token loop for reading pages, filling forms, chaining steps and verifying a submit.
---

# Driving a browser with turbo-browser

Aim for few calls and small results. Each call below replaces several one-action calls.

## Setup

Skip this section if the `tabs_batch` and `smart_fill_form` tools are already available.

turbo-browser-mcp is an MCP server that runs on the user's computer. It needs Node 20 or newer and Chrome, Edge, Brave or Chromium. Ask the user before you install it or change their MCP settings.

Claude Code:

```bash
claude mcp add turbo-browser -- npx -y turbo-browser-mcp
```

Gemini CLI:

```bash
gemini extensions install https://github.com/Tthanh2k6/turbo-browser-mcp
```

Clients with an `mcpServers` JSON config (Cursor, Claude Desktop and others):

```json
{ "mcpServers": { "turbo-browser": { "command": "npx", "args": ["-y", "turbo-browser-mcp"] } } }
```

Most clients need a restart before the tools show up. If they don't, run `npx -y turbo-browser-mcp --doctor` and tell the user what it reports.

By default the server first tries a Chrome that is already listening on `http://127.0.0.1:9222`, where the user may be signed in. Otherwise it starts its own headless browser. Options and limits: https://github.com/Tthanh2k6/turbo-browser-mcp#readme

## 1. Open with a snapshot, then only changes

Pass `returnSnapshot` to `tabs_batch` on Turn 1 so opening or navigating returns the initial snapshot in the same call. Later `inspect_compact` calls pass `onlyChanged` so the result lists only new or changed elements (marked `*`). Narrow big pages with `query` or `selector`. Use refs from the latest snapshot only.

```
tabs_batch {"operations":[{"action":"open","url":"https://example.com"}],"returnSnapshot":true}
inspect_compact {"mode":"forms"}
inspect_compact {"onlyChanged":true}
inspect_compact {"mode":"article","selector":"main","maxChars":3000}
```

For plain reading use `extract_clean_text` (`format` markdown, text or `table_json`).

## 2. Fill a whole form in one call

`smart_fill_form` takes every field at once. Comboboxes use `option`, uploads use file paths. It stops before Submit.

```
smart_fill_form {"fields":[{"selector":"#email","value":"a@b.co"},{"ref":"f0:e7","option":"Vietnam"},{"selector":"input[type=file]","file":"cv.pdf"},{"ref":"f0:e9","check":true}],"returnSnapshot":true,"snapshotMode":"forms"}
```

## 3. Chain steps

`batch_actions` runs steps in order. Set `returnSnapshot` to get the end state in the same reply. Add `snapshotQuery` when a re-render is large and you only need part of it.

```
batch_actions {"steps":[{"action":"click","text":"Next"},{"action":"wait","textNew":"Step 2"},{"action":"fill","selector":"#phone","value":"0900000000"}],"returnSnapshot":true,"snapshotQuery":"phone|Continue"}
```

Read feeds or paged lists with `collect` (`scrolls` or `nextText`/`nextSelector` + `maxPages`), which reads and de-duplicates:

```
batch_actions {"steps":[{"action":"navigate","url":"https://example.com/list"},{"action":"collect","selector":".row","scrolls":8,"maxItems":100}]}
```

## 4. Waiting

In `act_fast` or a step, `wait` accepts `text`, `textGone`, `url` or `loadState`. Use `textNew` to wait for text that was not on the page when the step started; plain `text` returns at once if the words already exist.

```
act_fast {"action":"wait","textNew":"Saved|Error","timeoutMs":8000}
```

## 5. Submit safely

Final actions (Submit, Send, Pay, Book, Schedule) are blocked unless `allowSubmit` is true. Pass `expect` so the reply says whether it worked. Prefer `textNew` over `textMatches`, because old text on the page also matches `textMatches`. Add `submissionKey` to stop a second submit.

```
batch_actions {"steps":[{"action":"click","text":"Schedule meeting"}],"allowSubmit":true,"expect":{"textNew":"confirmed","timeoutMs":8000},"submissionKey":"booking-2026-11-20"}
```

Check `submitVerified` in the result. If it is false, inspect the page before retrying.

## 6. Login, captchas, 2FA

Use `wait_for_human` with `urlMatches` or `selector`. The agent resumes in the same tab. Do not try to solve checks.

```
wait_for_human {"message":"Log in, then return","urlMatches":"/dashboard","timeoutMs":300000}
```

## 7. Tabs and separate sessions

`tabs_batch` opens and lists tabs in one call. Give `isolatedContext` a name to get separate cookies and storage, for example two accounts at once.

```
tabs_batch {"operations":[{"action":"open","url":"https://example.com","isolatedContext":"acct-a"},{"action":"open","url":"https://example.com","isolatedContext":"acct-b"}]}
tabs_batch {"operations":[{"action":"open_many","urls":["https://example.com/a","https://example.com/b"]}]}
```

## Tabs in the user's Chrome (required)

Through the Turbo Browser extension, every agent and session shares one tab group. Its name tells the user what is going on: "⏳ Turbo" with a glowing page edge means an agent is working, "✅ Turbo" means nobody is. The extension switches them. Your part:

1. Leave the group alone: no second group, no renaming, no moving the user's tabs into it.
2. Work only in tabs marked `"mine":true`, unless the user asked for one of theirs. Never close a tab without that mark.
3. Close a tab once you will not need it again.
4. Before your final answer, close all of yours in one call. This also switches the group to waiting. List in `keep` only tabs where a person still has to read, sign in or submit, and name those in your answer.
5. Leave the one empty tab that remains. It keeps the window and the group.

```
tabs_batch {"operations":[{"action":"close","mine":true,"keep":[7]}]}
```

Chrome can stay behind other windows: do not ask the user to bring it to the front.

## Habits

- Prefer `text`, `label` or `ref` targets over coordinates.
- One `batch_actions` call beats five `act_fast` calls.
- Treat an error as data: read it, fix the target, retry once.
- When a task asks for a final JSON line, output raw JSON on the last line with no prefix like "Final answer:" or code fences.
