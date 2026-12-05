# test/e2e

Owned by WP11 in [docs/work-packages.md](../../docs/work-packages.md). The whole application against headless Chrome and the [fake Google](../fake-google/README.md); nothing leaves the machine.

```
RANKCHECK_TEST_CHROME=<chrome> RANKCHECK_TEST_EXTENSION=<unpacked real extension> node --test test/e2e/e2e.test.ts
```

Without `RANKCHECK_TEST_CHROME` the tests are skipped. Without `RANKCHECK_TEST_EXTENSION` they use the stand-in extension of `src/browser/testdata`, which is what CI does: the real one is not in the repository.

| File | What it holds |
|---|---|
| `e2e.test.ts` | the acceptance run: 30 rows with mixed outcomes, a captcha on row 12 solved over the WebSocket, the process killed at row 20 and resumed, the filled workbook, the badges at screenshot time, the metrics, the unchanged input. And `node src/main.ts` itself: setup check, second start, shutdown |
| `app-process.ts` | the application as the first test runs it: `startApp` with the fake Google attached to every worker browser, noting each result's `data-rank` just before a screenshot |
| `harness.ts` | the temporary user profile, the app process, its API and the person's end of the hand-off |
