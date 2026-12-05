# src/engine

Owned by WP7 in [docs/work-packages.md](../../docs/work-packages.md).

- `engine.ts`: `createEngine(deps)` returns the `RunEngine` and `AttentionBroker`. Make one engine per run, with that
  run's journal, and share one `Policy` between engines so captcha history survives. The caller writes `run-created`
  and the workbook events, and saves the workbook.
- `row.ts`: the per-row search procedure.
- `names.ts`: screenshot file names.
- `testing.ts`: fakes of the browser, policy, bridge, journal, config store and clock.
- `golden/`: expected journals. After an intended change, rewrite them with `UPDATE_GOLDEN=1` and review the diff.
