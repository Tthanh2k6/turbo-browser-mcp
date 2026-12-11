# browser.lightwren.com: design notes (12 Dec 2026)

The page for turbo-browser-mcp has its own look, separate from lightwren.com. Family ties kept: the wren mark and a "by Lightwren" link in header and footer, honest copy, real numbers, a static page with no framework.

## Idea

The product's world is the browser inspector: a page, the boxes DevTools draws over its elements, and the text the agent gets back. The page shows the real test form the way `inspect_compact` numbers it (e1 to e11), next to the three tool calls an agent made on it, and a strip that replays the benchmark: 11 turns for a step-by-step MCP against 2 for turbo-browser-mcp, with the token total after each turn.

## Palette

Light, taken from the DevTools element highlight, not from a brand kit.

| Name | Hex | Use |
|---|---|---|
| Chrome | `#eceff1` | page background, the grey of a DevTools toolbar |
| Sheet | `#ffffff` | panels, the test form |
| Ink | `#1c2024` | text |
| Ref blue | `#1a5fb4` | element refs, links, the turbo lane |
| Margin orange | `#e8a25f` | the step-by-step lane (DevTools paints the margin box this colour: space that costs) |
| Paused yellow | `#fde9a6` | "Paused before Submit" banner, after DevTools' "Paused in debugger" |

Support: Ink 2 `#4a5159` (secondary text, 7:1 on Chrome), Rule `#cfd5da` (hairlines), Box `#8ab4e0` at 30 % (element highlight fill).

## Type

- Schibsted Grotesk (400 to 800) for headings and text. A sturdy news grotesk with a slightly squared feel; it reads well at 16 px and holds up large at 800. Not in the slop-check V02 table.
- Red Hat Mono (400, 500) for everything the agent reads or sends: refs, snapshot lines, tool calls, token counts. Narrower than JetBrains or Space Mono, so snapshot lines fit a phone.
- Numbers use `tabular-nums`.

## Layout

1920 (side margin 4.5 %, content spans the width):

```
| wordmark ........................ nav ............ by [wren] Lightwren |
| H1 (2 lines) + dek + buttons              | install card + facts       |
|---------------------------- INSPECTOR -------------------------------|
| test form with e1..e11 boxes    | agent: you > call 1 > call 2 > call 3|
| race: step-by-step  [1][2]...[11]   72,614      turbo [1][2]  811   |
|----------------------------------------------------------------------|
| h2 col | ask: prompts + 3 rows        | recorded GIF                  |
| h2 col | install tabs + code          | run it yourself box           |
| h2 col | compare table                | notes                         |
| h2 col | questions (2 columns)                                         |
| h2 col | writing + author                                              |
| footer                                                                 |
```

390: one column. Form fields put the label above the input, the agent log follows the form, the race lanes wrap their turn cells, sections drop the h2 column.

## Signature

The inspector band. Static by default (final state: boxes drawn, fields filled, Submit paused, totals shown), so it works without JS and with reduced motion. With motion allowed it replays once when it first comes into view, and a Replay button runs it again. The turn cells advance at the same pace for both lanes, so turbo finishes after two cells and the step-by-step lane keeps going. Token totals change per turn using the benchmark's own per-turn counts, never interpolated.

Hovering a snapshot line or a box links the two (DevTools habit).

## Data sources

- Form, refs, calls, results, per-call tokens: `scripts/readme-demo/inspect.mjs`, output saved in `docs/assets/run/`.
- Race numbers: `npm run benchmark` (S2), per-turn tokens 1,067 / 1,087 / 1,091 / 1,104 / 1,118 / 1,122 / 1,117 / 1,117 / 1,120 / 1,131 / 1,123, cumulative 72,614, turbo 811. Re-run gave the same totals on 12 Dec 2026.

## Rejected

- Near-black terminal with one neon green: the default dev-tool look, and Stagehand (same market) already uses green.
- A fake browser window (traffic lights, URL bar) around the page or the demo: slop-check I05, and Stagehand frames its whole site that way.
- Corner-bracket "selection" marks around charts: seen on Stagehand.
- Cream paper with serif, and the Lightwren IBM Plex template: the owner asked for each product to look like its own thing.
- An animated counter that interpolates numbers: it would show token totals that never happened.
- A mono label above every section, three feature cards in a row.
