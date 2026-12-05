# src/app

Owned by WP11 in [docs/work-packages.md](../../docs/work-packages.md). The application: it builds the real modules and does what none of them does on its own. `src/main.ts` is only the command line around it.

| File | What it holds |
|---|---|
| `app.ts` | `startApp`: configuration, the single instance, one policy, the server, one engine per opened run, the app window, the log files and the shutdown |
| `saving.ts` | `<stem>.ranked.xlsx` in the run folder: every `output.save_every_rows` rows or `save_every_s` seconds, and on pause, stop and finish; tried again every 30 s while Excel holds it |
| `history.ts` | one line of `history.csv` for each session that ends; lines that cannot be written wait in `history-pending.jsonl` |
| `found-rate.ts` | `canary.found_rate_watch` |
| `setup.ts` | the Setup check's actions (`contracts/setup.ts`) |
| `testing.ts` | a run with a hand-driven engine, for the tests of this folder |

## Found-rate watch

It compares the last 50 rows this run searched itself (FOUND or NOT_IN_TOP_20; carried-over rows do not count) with the newest earlier run in `output.dir` that has the same sheet name, the same workbook bytes or file name, and at least 50 searched rows. Below half of that run's found rate it puts a warning in the banner and the log, and takes it down when the rate recovers. The run is not stopped.

## Where things go

Everything of the application's own is under `%LOCALAPPDATA%\rankcheck`: `config.toml`, `rankcheck.lock`, `history.csv`, `logs\rankcheck.log`, the profiles and the extension. Each run folder gets its own `rankcheck.log` too. `chrome.extra_args` go to the app window's Chrome as well as to the worker. The session token is printed to the console only when no window opened, and never logged.

## Shutdown

Quit in the window, Ctrl+C, closing the console and `SIGTERM` all do the same: stop the run, save the workbook, write `history.csv`, close both Chromes and the server, release the lock. `main.ts` ends the process after 30 s whatever happens; the journal already has every finished row.
