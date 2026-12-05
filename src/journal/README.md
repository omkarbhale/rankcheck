# src/journal

Owned by WP3 in [docs/work-packages.md](../../docs/work-packages.md). Import from `index.ts`.

- `journal.ts`: `openJournal(runFolder)` implements `Journal` over `journal.jsonl`. It fsyncs after `row-finished` and `run-state`. A truncated last line is ignored with a warning and removed before the next append; an unreadable line anywhere else throws.
- `fold.ts`: `foldJournal`, `carryOver`, and `pendingRows(rows, results)`, the rows that have no result yet.
- `run-folder.ts`: `createRunFolder`, `writeRunInfo` and `readRunInfo` (`run.json`), `findRunsByInputHash`, and `listRuns`.

`testing.ts` holds builders used only by the tests.
