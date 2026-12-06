# ISS-1509 B2 measurements

Scripts behind plan B2's evidence (the duplicate-refusal rule, the lock-held cost, contention). They never touch a board you give them: `loadProject` itself can write (it recovers a pending transaction journal), so each supplied board is first copied into a fresh temporary directory (refused, with nothing copied or loaded, when its `.story` is or holds a symlink) (`copyBoard` in `stress-lib.mts`), and every read and write happens on the copy. Stress boards are built in fresh temporary directories too. Every such directory carries a throwaway mark and is removed on exit, and the writers (`makeBoard`, `makeAdversarialBoard`, `worker-b2.mts`) refuse any directory without the mark. Run from `storybloq/` with `npx tsx scripts/iss1509-b2/<script> <args>`.

Inputs:
- A board: a copy of a `.story/` directory (copy it; never point the scripts at a live board you are writing to). The plan's figures used a copy of the workspace ledger taken 2026-12-06 (1,508 issues, latest ISS-1512).
- `labels-b2.json`: the hand labels, by display number: 14 hard negatives (different defects sharing a file or component and terms) and 8 positives (true duplicates).

Scripts:
- `measure-b2.mts <board>`: the last 50 filings and plan A's 11 known pairs at several score thresholds, refusal set filtered to open or inprogress before the cut.
- `negatives-b2.mts <board>`: every historical filing matched against the then-open earlier issues; one JSON line per matched pair (prints titles: keep that output out of public places).
- `rules-b2.mts <board> labels-b2.json` and `rule2-b2.mts <board> <negatives output>`: the labelled pairs and all matched pairs under the stripped-title rule (c).
- `evidence-capped-b2.mts <board> labels-b2.json`: the exact capped search (stress-lib `precheckCapped`) over the whole history.
- `bench-b2.mts`, `typical-b2.mts`, `capped-b2.mts`, `rep-b2.mts <board>`: single-process timings and operation counts on stress boards (`stress-lib.mts`) and on a board copy.
- `contend-b2.mts <tsx path>`, `contend-capped-b2.mts <tsx path>` (each builds its own board): separate processes (`worker-b2.mts`) contending for the real project lock with an unrelated `issue update`.
- `size-b2.mts`: tools/list byte deltas of the proposed MCP properties.

The capped search's cap is 10 (`CAP` in `stress-lib.mts`). `selfcheck-b2.mts` checks that isolation (a symlinked `.story`, or a symlink inside it, is refused with the original left byte-identical). `results/` holds the 2026-12-06 outputs (files named `-cap25` predate the cap of 10; `capped-10-vs-25.txt` alternates the two caps under one load), ids and numbers only. Limits (plan B2 section 2a): each issue's current text is used and only status is set back to the filing date, so this is a retrospective approximation; rule (c)'s 0.45 was fitted on the same matches it is measured on.
