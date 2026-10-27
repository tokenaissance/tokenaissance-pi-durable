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

## `pnpm verify:sandbox` — what a real container decides

The script boots `wrangler dev` (workerd) with a Docker container and asserts seven
things; the last two were added on 2026-10-27 and are the ones a fake cannot answer.
Recorded here because the numbers are the point:

| Check                               | Evidence                                                                                                                                         |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| 5. stopping a run kills its command | `sleep 120` is in `/proc` before the abort and gone after it (the image has no `ps`, so the check reads `/proc/*/cmdline` and skips its own pid) |
| 6. `read` decides by file type      | nine files written with `python3`, exact bytes                                                                                                   |

The file-type matrix, run through the same call `read` makes (`openBinaryReader` then
`scanLines`):

| File         | Bytes                           | Result                                                                                             |
| ------------ | ------------------------------- | -------------------------------------------------------------------------------------------------- |
| `notes.txt`  | ASCII                           | text, 2 newlines                                                                                   |
| `zh.txt`     | UTF-8 Chinese                   | text, 2 newlines                                                                                   |
| `empty.txt`  | 0                               | text, 0 newlines                                                                                   |
| `edge.txt`   | 8189 × `a` + a 3-byte character | text, 1 newline — the character is split by the 8 KiB boundary and must not be mistaken for binary |
| `image.png`  | PNG header                      | `binary file (16 bytes)`                                                                           |
| `doc.pdf`    | `%PDF-1.4` + non-UTF-8 comment  | `binary file (26 bytes)`                                                                           |
| `bundle.zip` | `PK\x03\x04` + NUL              | `binary file (10 bytes)`                                                                           |
| `run.elf`    | `\x7fELF`                       | `binary file (8 bytes)`                                                                            |
| `data.gz`    | gzip header                     | `binary file (14 bytes)`                                                                           |

Mutation-checked: with the guard disabled, the five binary files come back as text —
`doc.pdf` as `{"ok":true,"newlines":2}`, which is exactly the mojibake a model used to
receive — while the four text cases stay green. The assertions discriminate; they do
not fail as a block.
