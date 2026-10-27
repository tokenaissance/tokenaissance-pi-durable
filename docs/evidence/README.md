# Evidence

Screenshots and measurements kept with the code they justify, so a later reader can
check the claim instead of trusting a commit message.

## `agent-long-run-1440.png`, `agent-long-run-390.png`

The conversation surface on 2026-10-26 (dev), after the streaming and scroll fixes and
the reasoning consolidation. One five-step task — write a file, measure it, append a
section, measure again, summarise — rendered as:

- **one** "Thought process · 3 steps · 28 words" disclosure for the whole turn (it used
  to be eight separate disclosures, one per step);
- tool cards inline with their result summaries (`write Successfully wrote to …`,
  `bash 53 cache-notes.md`);
- per-turn cost and time (`1,886 tokens · $0.0010`, `09:33 PM`) with copy and retry;
- the view pinned to the newest message instead of the top.

Measured during the same run with a 130 ms DOM sampler:

| Observation                           | Before                | After                            |
| ------------------------------------- | --------------------- | -------------------------------- |
| Reasoning visible while streaming     | only at `message_end` | grows 104 → 560 chars over 3.5 s |
| `scrollTop` while content grows       | 0 (never follows)     | follows (27 → 292 → 598)         |
| Commit-time scroll collapse           | 911 → 0               | none observed (`topResets: []`)  |
| Reasoning disclosures per 5-step turn | 8                     | 1                                |

## `agent-320.png`, `agent-414.png`, `agent-768.png`, `workspace-320.png`

The same conversation surface and the workspace panel at the three widths the earlier
screenshots did not cover (2026-10-27, dev, headless Chromium). Measured with a DOM
probe rather than by eye:

| Width | Horizontal overflow      | Composer              | Header  | Folder button | Workspace panel                           |
| ----: | ------------------------ | --------------------- | ------- | ------------- | ----------------------------------------- |
|   320 | none (`scrollWidth` 320) | present, 16 px inset  | present | 44 × 44       | 240 px wide, flush right, nothing clipped |
|   414 | none (`scrollWidth` 414) | present, 16 px inset  | present | 44 × 44       | 311 px wide, flush right                  |
|   768 | none (`scrollWidth` 768) | present, 280 px inset | present | 32 × 32       | 384 px wide, flush right                  |

No element's bounding box crossed the viewport edge at any of the three widths (the probe
lists every node whose `right` exceeded `innerWidth`; all three came back empty). The panel
is 75 % of the viewport, which is its designed width — cramped at 320, and it scrolls
vertically rather than growing wider.
