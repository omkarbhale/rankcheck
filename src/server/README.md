# src/server

Owned by WP10 in [docs/work-packages.md](../../docs/work-packages.md). The routes are listed in [docs/interfaces.md](../../docs/interfaces.md#local-server-api-contractsapits).

| File | What it holds |
|---|---|
| `server.ts` | `startServer`: HTTP and the WebSocket on `127.0.0.1`, the `Host` and token checks, routes, static files, screenshots |
| `runs.ts` | uploads, preview, run folders (new, resume, carry-over) and the open run's rows |
| `window.ts` | `openAppWindow` (the Chrome `--app` window) and `claimInstance` (`rankcheck.lock`) |
| `testing.ts` | the fake engine and fake worker tab used by the tests and the demo |

## What the application ([src/app](../app/README.md)) supplies

1. `claimInstance(appDataDir())`. If it returns `running`, the other window is already coming forward: exit.
2. `startServer({...})` with the config store, `workbookIO`, `computeMetrics`, `preflight`, the app version, `historyDir`, `uiDir`, and `createEngine`, which is called once per opened run with that run's folder, `journal` and hand-off `channel`. Use that journal instance for every append.
3. `lock.publish(server.port, server.token)`, then, when `ui.open_window` is set, `openAppWindow({ chromePath, url: server.url, profileDir, notifications: ui.desktop_notifications })`. Pass its `focus` as `focusWindow`.
4. `server.onRunOpened(run => …)` to save the workbook as rows finish (`run.engine.onRowFinished`, with `run.results`, `run.columns` and `run.runFolder`) and to write `history.csv`. `server.setNotice(text)` puts a message in the banner, and `server.log` and `onLog` carry the log.
5. `setup`: the Setup check's actions. Without it the `/api/setup` routes answer 404 and the screen shows only the checks.
6. `onQuit`: close the window, the server and the lock, then exit.

A run opened with `carry-over` has `row-finished` events for the carried results at the start of its journal, before any session.

## Trying the window by hand

```
node src/server/demo.ts
```

prints the address of the window running against a fake engine, with a stand-in captcha on the fifth row.

`RANKCHECK_TEST_CHROME=<chrome> node --test src/server/browser.test.ts` drives every screen in headless Chrome. Add `RANKCHECK_UI_SHOTS=<folder>` to keep a picture of each.
