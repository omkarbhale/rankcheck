# rankcheck work packages

This is the implementation plan for [design.md](design.md). Each package below is written to be handed to a worker as it stands. Read [design.md](design.md) for the reasons and [interfaces.md](interfaces.md) for the exact contracts.

## Rules for every package

- **Toolchain.** Node.js 24 LTS and TypeScript in the erasable subset: no `enum`, `namespace`, or parameter properties. Sources run directly with `node`. Tests use `node --test` (built-in runner). Type checking uses `tsc --noEmit`. Formatting uses the repository's Prettier config (WP0).
- **Dependencies.** Use only the agreed ones: `puppeteer-core`, `exceljs`, `ws`, `smol-toml`, plus `esbuild`, `typescript`, `prettier` and `@types/*` as dev dependencies. Any other dependency needs a note in the pull request with the reason. No native modules.
- **Contracts.** Import contracts from `src/contracts`. Do not change them silently: a contract change goes into `docs/interfaces.md` and `src/contracts` in the same pull request.
- **Tests.** Tests never contact Google or any other internet host. Browser tests use the fake Google server from WPF and the installed or downloaded Chrome given by `RANKCHECK_TEST_CHROME`. They are skipped with a clear message when that variable is unset.
- **Platform.** Windows is the target platform, so use `node:path` everywhere and never assume `/` paths. CI runs on `windows-latest` and `ubuntu-latest` (WP12).
- **Done means** `npm run typecheck` and `npm test` pass, and the package's acceptance check below is demonstrated in the pull request description.

## Order

```
WP0 ──┬─► WP1  WP2  WP3  WP4  WP5  WP6  WP7  WP8  WP9  WP10  WPF   (all parallel)
      │                                   │
      └─► WP12 (pipeline early) ─────────►├─► WP11 (integration) ─► WP12 (final zip) ─► WP13 (field calibration)
```

The order constraints that genuinely exist:

- WP0 comes first, because every package imports its contracts.
- WP11 needs all of WP1 to WP10 and WPF.
- WP12's final artifact needs WP11.
- WP13 needs a working zip.

Nothing else depends on another package's implementation: WP7 builds against fakes of WP4, WP5, WP6 and WP8, WP10 builds against a fake engine, and so on.

---

## WP0: Repository scaffold and shared contracts

**Goal.** Give everyone a buildable, testable repository and the shared types.

**Scope.**
- `package.json` with scripts `typecheck`, `test`, `format`, `build` (placeholder until WP12), `dev` (`node src/main.ts`). Set `"type": "module"` and `"engines": { "node": ">=24" }`.
- `tsconfig.json` (strict, `noEmit`, `module: nodenext`, `erasableSyntaxOnly`, `allowImportingTsExtensions`), Prettier config, `.editorconfig`, `.gitignore` (`node_modules`, `dist`, `*.tmp`).
- `src/contracts/*.ts`, exactly as in [interfaces.md](interfaces.md), plus `DeepPartial`, the error classes (`ConfigError`, `WorkbookLockedError`) and `rowKeyId`.
- `src/main.ts` stub that prints the version.
- Empty module folders, each with a `README.md` naming its owning package.
- A sample test, to prove the test runner works.

**Acceptance.** `npm ci && npm run typecheck && npm test` passes on Windows and Linux. Every contract in interfaces.md compiles and is exported from `src/contracts/index.ts`.

---

## WP1: Configuration

**Goal.** Load, validate, live-update and save `config.toml` as specified in [config.md](config.md).

**Owns.** `src/config/`: `schema.ts` (one entry per key with type, default, range or enum, description, `live` flag), `load.ts`, `render.ts`, `store.ts` (implements `ConfigStore` and `LIVE_KEYS`).

**Must.**
- Create the file with every default and comment on first run.
- Merge a partial file over the defaults, and report unknown keys as warnings.
- Validate types, ranges and enums, with per-key messages.
- Expand `%VAR%` references and the empty-path defaults: `%LOCALAPPDATA%\rankcheck\…` and `%USERPROFILE%\Documents\rankcheck`.
- Make `save()` rewrite the file from the schema, so comments survive. Write a temporary file and rename it.
- Make `update()` reject non-live keys while a run is active (the caller passes a flag).

**Acceptance.**
- Unit tests: round-trip of the default file; partial file merging; every validation error; `%LOCALAPPDATA%` expansion on Windows and a fallback on Linux (`~/.local/share`).
- The defaults in `schema.ts` equal [config.md](config.md), enforced by a test that parses the TOML block from config.md and compares.

---

## WP2: Workbook I/O

**Goal.** Read the friend's sheet and write the filled copy without touching the original.

**Owns.** `src/workbook/` (implements `WorkbookIO`), `test/fixtures/workbooks/`.

**Must.**
- `inspect`: list the sheets, detect columns from the header row (the synonyms are in config.md under `[input]`), count data rows, and warn about charts, pivot tables, macros (`.xlsm`) and merged cells in the mapped columns.
- `readRows`:
  - trim keywords
  - parse the domain (`DomainOf` lives in WP5's helpers; implement it here if WP5 has not landed, then reconcile in WP11)
  - mark rows `SKIPPED` for an empty keyword, an unparsable URL, or `has-ranking` when configured
- `writeFilled`:
  - Write the rank, `not_found_value` or `failed_value` into the ranking column, adding a `Ranking` column if there is none.
  - Append the configured added columns after the last used column, with the header style copied from the ranking header.
  - Write `RC Checked at` as local time text, and `RC Screenshot` as a relative hyperlink (`;`-joined text when there are two pages).
  - Leave every other cell, style, width, freeze pane, filter and data validation as exceljs preserves it.
  - Write to a temporary file, then rename. Map `EBUSY` and `EPERM` to `WorkbookLockedError`.

**Acceptance.**
- Fixture tests: a workbook with formatting, column widths, a frozen header and data validation round-trips with only the expected cells changed (compare the cells of both files).
- The mixed-case header "Keyword / URL / Ranking" is detected.
- A file with no ranking column gets one.
- 800 rows are written in under 3 s.
- A simulated locked target (an open file handle on Windows CI) raises `WorkbookLockedError`.

---

## WP3: Journal and resume

**Goal.** An append-only event log that is crash-safe and the single source of truth.

**Owns.** `src/journal/` (implements `Journal`, `FoldJournal`, `CarryOver`), run folder helpers (`createRunFolder`, `findRunsByInputHash`, `run.json` read and write).

**Must.**
- Append one JSON object per line.
- `fsync` after `row-finished` and `run-state` events.
- Tolerate a truncated last line (a crash mid-write) by ignoring it with a warning.
- The fold yields the latest result per row, the in-progress rows and the attempt counts.
- Carry-over reuses results only when the `rowKeyId` is unchanged.
- Name run folders `<stem>-<yyyy-mm-dd-hhmm>`, adding `-2`, `-3` and so on if the name is taken.

**Acceptance.**
- Tests: fold over synthetic event streams. Kill-safety: write events, truncate the file at random offsets, and fold successfully.
- Resume never returns a `FOUND` or `NOT_IN_TOP_20` row as pending.
- Carry-over with an edited sheet (rows inserted, keywords changed) keeps exactly the unchanged rows.

---

## WP4: Browser session

**Goal.** Start and own the headless worker Chrome, with the extension loaded and the guards on.

**Owns.** `src/browser/`: `discover.ts` (Chrome discovery order from the design), `session.ts` (`BrowserSession`, `SearchTab`), `extension-source.ts` (copy from the friend's Chrome profiles skipping `_metadata`, download the CRX from the Web Store update URL and strip the CRX3 header, folder choice), `prefs.ts`, `preflight.ts` (`Preflight`).

**Must.**
- **Launch** with `puppeteer.launch({ executablePath, headless: cfg.chrome.headless, pipe: true, userDataDir, enableExtensions: [extension.path, ...extra_paths], ignoreDefaultArgs: ['--enable-automation'], args: ['--disable-blink-features=AutomationControlled', `--window-size=…`, '--no-first-run', '--no-default-browser-check', ...extra_args] })`.
- **Before the first launch,** write the profile preference `net.network_prediction_options = 2` into `<profile>/Default/Preferences` when `disable_preloading` is set. Read it back in preflight.
- **On every tab:**
  - user-agent override (`HeadlessChrome` → `Chrome`) when `fix_user_agent` is set
  - focus emulation
  - viewport
  - `setBlockedDomains`, which blocks the row domains plus `*://*.google.*/goto?*` and `*://*.google.*/url?*` through CDP `Fetch` interception on the browser target (`Network.setBlockedURLs` does not stop navigations)
- **Enforce the navigation allowlist** in `navigate`:
  - `https://<google.domain>/search?…`
  - `https://<google.domain>/sorry/…`
  - `https://consent.google.*/…`
  Anything else throws.
- **`setSiteList`:** find the extension's service worker target and `evaluate` `chrome.storage.sync.set({ mysites, 'counter-enabled': true, 'highlighting-enabled': true })`.
- **`settle`:** wait for network quiet (bounded by `serp.settle_ms`), then for `[data-rank]` on result items (bounded by `extension.wait_ms`). If no item carries `data-rank` by then, append and remove one hidden empty element (the extension numbers only on DOM mutations) and wait once more.
- **`screenshot`:** full page, in the configured format and quality.
- **Preflight checks:**
  - Chrome found and version
  - pipe connection
  - extension loaded, and numbering items on `https://<google.domain>/search?q=rankcheck-preflight`, answered from a built-in fixture by `Fetch.fulfillRequest` so no request leaves the machine. The real extension only runs on Google hosts, so a 127.0.0.1 page cannot test it.
  - screenshot non-empty
  - preloading preference value
  - output folder writable
  - free disk space at least 1 GB
  Each check comes with a fix text.
- **`relaunchHeaded(url)`:** close the headless browser and reopen the same profile with `headless: false` at that URL (hand-off fallback).

**Acceptance.** With `RANKCHECK_TEST_CHROME` set:
- The test extension and a copy of the real extension load headless on current Chrome.
- A seeded site list makes the real extension number a local `SC7lYd` fixture page.
- Navigation to a non-allowlisted URL throws.
- A request to a blocked domain fails with `net::ERR_BLOCKED_BY_CLIENT`.
- The preloading preference reads back as 2.
- Preflight passes on Windows CI with the runner's installed Chrome.

---

## WP5: SERP analysis page script

**Goal.** One self-contained page function that classifies a Google page and reads the numbered results, plus the matching and decoration helpers.

**Owns.** `src/serp/`: `analyse.page.ts` (`SERP_ANALYSE_SOURCE`), `decorate.page.ts` (`SERP_DECORATE_SOURCE`), `match.ts` (`MatchTarget`, `DomainOf`).

**Must.**
- **Classify** the page as one of these kinds:
  - `captcha`: `/sorry/` with `#captcha-form` or a reCAPTCHA iframe
  - `hard-block`: `/sorry/` with neither
  - `consent`: a `consent.google.*` host or the in-page consent dialog
  - `results` or `no-results`
  - `unexpected`: anything else
- **Read items** with `result_selector`. For each: `builtinRank = start + index + 1`; `extensionRank` from `data-rank`; `extensionHighlighted` from the `serptrends-item` class; `shownUrl` from the first `cite` (text with `›` breadcrumbs), or from a direct `http(s)` link if present, never resolving `/goto`; `host` (lower case, without `www.`), title from `h3`, and trimmed `text`.
- **Also read** `resultTitleCount` (`#rso a h3`), the `nextPageHref` of `#pnnext`, and the corrected query ("Showing results for").
- **Match** modes as in config.md.
- **Decorate:**
  - an outline on the highlighted item
  - a pinned banner, at the top of the document flow so full-page screenshots include it
  - fallback numbers drawn in the extension's position but styled differently, with a label

**Acceptance.**
- Tests run against the WPF fixtures in a real headless Chrome when available, and against jsdom-free static assertions otherwise: the expected `items`, `kind`, `start`, `nextPageHref` and `shownUrl` for every fixture.
- Fixtures include page 1 and page 2 (numbers 11 and up), captcha, hard block, consent, no results, a layout change (titles without `SC7lYd`), and sitelinks.
- `MatchTarget` tests cover subdomains, `www.`, look-alike domains and IDN hosts.

---

## WP6: Policy

**Goal.** All pacing, break, backoff and stop rules in one pure, testable unit.

**Owns.** `src/policy/` (implements `Policy`), with injectable `Clock` and `Rng`.

**Must.**
- **Gaps:**
  - a global gap between page loads (page 1 and canary): uniform `[min_gap_s, max_gap_s]`
  - page 2: `[page2_min_gap_s, page2_max_gap_s]`
  - while backoff is active: × `backoff_factor` for `backoff_searches` loads
- **Breaks:** after a random count in `[break_every_min, break_every_max]`, for `[break_min_s, break_max_s]`.
- **Limits:** `max_searches_per_session`; `active_hours`, waiting until the window opens.
- **Captcha rules:**
  - Solved: cooldown `[cooldown_min_s, cooldown_max_s]`, then backoff.
  - Storm: `storm_count` captchas within `storm_within_searches` loads, or `storm_per_hour` within 60 minutes. Stop the run, with `resumeNotBeforeMs = now + storm_cooldown_min`.
  - Hard block: stop, with `hard_block_cooldown_min`.
- **Canary:** `misses_to_stop` consecutive misses mean a stop.
- **Concurrency:** `acquireSlot` grants slots in FIFO order across tabs, and `concurrency.tabs` limits the slots in flight.
- **`reconfigure`** applies live keys from the next slot.

**Acceptance.**
- Unit tests with a fake clock:
  - 1,000 simulated loads at the defaults produce gaps within range, with the mean near 21 s and breaks at the configured cadence.
  - Every storm and hard-block path is covered.
  - `canResume` before and after the cooldown.
  - Live reconfiguration takes effect on the next slot.
  - Two tabs never start page loads closer together than the gap.
- A simulation script prints the estimated hours for 800 rows at the defaults: 8 to 10 hours with a 50% page-2 rate.

---

## WP7: Run engine

**Goal.** Process rows: drive the tabs, apply the policy, hand captchas to the person, produce `RowResult`s and own run state.

**Owns.** `src/engine/`: `row.ts` (the per-row procedure in the design's "Search procedure for one row"), `engine.ts` (implements `RunEngine` and `AttentionBroker`), `names.ts` (screenshot naming: `NNNN-p<page>-<slug>.jpg`, slug ASCII-folded `[a-z0-9-]` of 40 characters or fewer, `-a2` suffix on collision).

**Consumes.** `BrowserSession`, `SearchTab`, `Policy`, `HandoffBridge` (through the broker), `Journal`, the SERP sources and match, and `ConfigStore`. Use **fakes** for all of them in tests.

**Must.**
- **Queue** pending rows in sheet order and run up to `concurrency.tabs` workers.
- **Per row:**
  - Call `policy.acquireSlot('page1')`, `navigate`, `settle`, `analyse`.
  - Classify the result: on a match, finish. Otherwise acquire `page2` and navigate to `nextPageHref` with page 1 as the referrer, falling back to the `start=10` URL.
  - Decorate and take screenshots per `screenshot.pages`.
  - Write the journal events.
  - `fsync` the screenshot before `row-finished`.
- **Captcha or consent:** `AttentionBroker.request`. It pauses all workers, publishes `attention` status, starts the bridge, waits for the tab to reach a results page (resolved) or for the timeout, then reports to the policy. After a resolved attention, the page that is now loaded is used as the row's results page.
- **Errors:**
  - layout-changed: pause the run
  - unexpected-page twice in a row: pause
  - navigation error: retry once after the gap, then `FAILED (navigation-error)`
  - extension-missing while `extension.required`: pause
- **Control:**
  - Pause finishes pages in progress.
  - Stop closes the browser.
  - Resume honours `policy.canResume`.
  - `retryFailed` re-queues failed rows within `retry.max_attempts`.
  - Auto-retry at the end per config.
- **Canary:** at session start and every `canary.every_rows` rows, run the canary through the same row procedure. It is not a sheet row. Report the outcome to the policy.
- **Site list:** call `setSiteList` and `setBlockedDomains` when the row's domain changes.

**Acceptance.** Tests with fakes:
- found on page 1 (one load)
- found on page 2 (two loads, rank from page 2)
- not found (two loads, two screenshots)
- a captcha mid-row that resumes with the returned page
- a captcha timeout
- a storm stop
- a layout change pausing the run
- pause and resume during a gap
- a crash and resume, where a finished row is not redone
- two tabs sharing slots

Journal output is checked against golden files.

---

## WP8: Hand-off bridge

**Goal.** Show the headless tab live in the UI and forward the person's input.

**Owns.** `src/handoff/bridge.ts` (`HandoffBridge`), `ui/handoff-view.js` (`mountHandoffView(canvas, channel)`, plain ES module, no dependencies).

**Must.**
- **Server side:**
  - `Page.startScreencast({ format: 'jpeg', quality: 70, maxWidth, maxHeight, everyNthFrame: 1 })`.
  - Forward frames with `seq`, and call `Page.screencastFrameAck` only after the client's `ack`.
  - Map client coordinates to CSS pixels with the last frame's metadata (`x / (canvasScale) / pageScaleFactor`, `y − offsetTop`).
  - Dispatch `Input.dispatchMouseEvent`, `Input.dispatchKeyEvent` (with `windowsVirtualKeyCode` for Enter, Tab, Backspace and the arrows) and `Input.insertText`.
  - Stop the screencast on `stop()`. Handle `reload` (navigate to the current `/sorry/` URL) and `open-visible` (delegated to the engine).
- **Client side:**
  - Draw frames to the canvas, keeping the aspect ratio.
  - Capture mouse, wheel and keys only while the canvas has focus.
  - Show "connecting" or "live" state.

**Acceptance.**
- With a real headless Chrome against the WPF fake captcha page (a button inside a cross-site iframe, which marks itself solved and redirects to a results page): frames arrive, and a simulated client click at the button's frame coordinates solves it.
- A typed text reaches an input inside the iframe.
- No unacknowledged backlog grows beyond 2 frames.
- Manual check: solve the fake captcha by hand in the UI page served by a tiny test harness.

---

## WP9: Metrics

**Goal.** Compute every metric in the design from the journal, and maintain `history.csv`.

**Owns.** `src/metrics/` (`ComputeMetrics`, `HistoryLine`, `appendHistory(path, line)`).

**Must.**
- Compute all fields of `MetricsSnapshot` for the whole run and the last 10 minutes, plus per-minute buckets with the state, and the ETA (remaining rows × recent seconds per row, including breaks).
- `history.csv`: append one row per session with the columns named in the design. If the header changes, start a new file `history-<n>.csv` instead of corrupting the old one.

**Acceptance.** Golden tests on synthetic journals covering:
- captchas per 100 loads, per minute and per hour
- loads between captchas
- solve time median and maximum
- agreement rates
- gap percentiles
- an ETA within 10% on a steady synthetic run

The CSV opens in Excel with correct columns (manual check, or a test that parses it back).

---

## WP10: Local server and UI

**Goal.** The single window: load the sheet, control the run, show progress, the attention panel, metrics, settings and the setup check.

**Owns.**
- `src/server/`: HTTP and WebSocket server on `127.0.0.1`, the token check and `Host` check, the routes in interfaces.md, the static file server, screenshot serving, and opening the folder with `explorer.exe`.
- `src/server/window.ts`: launch the app window with the installed Chrome `--app=http://127.0.0.1:<port>/#<token> --user-data-dir=%LOCALAPPDATA%\rankcheck\ui-profile --window-size=1280,860` over a pipe, keep the pipe to call `Browser.setWindowBounds` and `Page.bringToFront` on attention, and record the single-instance lock file `rankcheck.lock` (port, token, pid).
- `ui/`: `index.html`, `app.js`, `styles.css`, with these screens: Run, Metrics, Settings, Setup check, and the Attention overlay hosting WP8's `handoff-view.js`.

**Must.**
- Everything in the design's "The single-window UI" section:
  - drag-and-drop or file-input upload
  - sheet and column confirmation with a preview and the estimate
  - the resume offer
  - the state banner with countdowns
  - a virtualised row table with a status filter and the screenshot viewer
  - the log
  - Settings generated from the WP1 schema, with live keys editable during a run
  - Setup check from `/api/preflight`
  - attention sound, title flash and desktop notification
- Accessible: keyboard operable, sufficient contrast.
- Plain ES modules, no framework, no build step.

**Acceptance.**
- Against a **fake engine** (a scripted `RunEngine` that emits statuses, rows and an attention), all screens work in Chrome.
- Unit tests for the routes: the token is required, and a bad `Host` gets 403.
- A second start finds the lock and focuses the existing window.
- Screenshots of each screen are attached to the pull request.

---

## WPF: Fake Google server and fixtures

**Goal.** Let every other package test without touching Google.

**Owns.** `test/fake-google/` (`attachFakeGoogle(browser, scenarios)`: a request-interception layer, plus a tiny HTTP server for the cross-site captcha iframe), `test/fixtures/serp/`.

**Must.**
- Answer `https://www.google.com/search?q=&start=` (and the other Google URLs the scenarios use) from fixture files keyed by query and start. Do this inside Chrome, with CDP `Fetch.enable` and `Fetch.fulfillRequest` on every page target, including tabs the engine opens later (hook `targetcreated`). This keeps real Google URLs, so the real extension's content script (which matches only `https://*.google.*`) runs exactly as on the live site. Fail every other non-loopback request, so tests cannot reach the internet. The fixtures follow the 2026 markup observed in the design's evidence: `div[jscontroller="SC7lYd"]` items with `cite`, `h3` and `/goto?url=` links, AI Overview, People also ask, a short-video carousel, `#pnnext`, and "Showing results for".
- Provide scripted scenarios through query names, for example `q=captcha-once` redirects to `/sorry/` with a fake captcha: a button in a cross-site iframe served from a second port, which on click redirects back to the results page. Also `q=hard-block` (429), `q=consent` (redirect to a consent page), `q=layout-change`, and `q=slow` (delayed load).
- Make every fixture page change its DOM shortly after load, for example by appending one element after 500 ms as live Google does, so the real extension's MutationObserver fires. Keep one deliberately static fixture to test WP4's settle nudge.
- Serve the fake captcha's iframe from a second origin (for example `https://captcha.rankcheck.test`, also intercepted), so the iframe is cross-site and out of process, like reCAPTCHA.
- Include a fixture-capture guide: how WP13 saves real pages (Chrome "Save page as, webpage complete" with the extension active) and anonymises them into fixtures.

**Acceptance.**
- A Puppeteer smoke test loads each scenario in headless Chrome.
- The real "Google rank checker" extension, seeded, numbers the fixture results 1 to N on page 1 and 11 and up on page 2.

---

## WP11: Integration and end-to-end tests

**Goal.** Wire the modules into the application and prove the whole flow against the fake Google.

**Owns.** `src/main.ts` and `test/e2e/`.

**Must.**
- `main.ts`: load config; take the single-instance lock; start the server; open the window; on `POST /api/run` build the engine with the real modules; journal and workbook saving cadence (save every N rows or seconds, retry when locked); `history.csv` on session end; graceful shutdown.
- Reconcile any duplicated helper (for example `DomainOf`).

**Acceptance.** End-to-end tests with headless Chrome, the fake Google and the real extension copy:
- A 30-row workbook runs to completion with mixed outcomes.
- A captcha appears on row 12 and is solved through the WebSocket hand-off client.
- The process is killed at row 20 and restarted, and the resumed run redoes no finished row.
- The output workbook has the expected values and columns, the screenshots show the extension's numbers (the test checks `data-rank` badges exist at screenshot time), and the metrics endpoint reports 1 captcha.
- The original input file's hash is unchanged.

---

## WP12: Packaging and CI

**Goal.** One zip the friend double-clicks.

**Owns.** `packaging/`: `build.mjs` (esbuild bundle of `src/main.ts` to `app/rankcheck.mjs`, copy of `ui/`), `fetch-node.mjs` (downloads the official Node 24 LTS `win-x64` zip, verifies `SHASUMS256.txt`, extracts `node.exe`), `Start rankcheck.cmd`, `README.txt`; GitHub Actions workflows (`ci.yml`: typecheck and test on Windows and Ubuntu; `release.yml`: build the zip on tag).

**Must.**
- The zip layout is exactly as in the design.
- `Start rankcheck.cmd` uses `%~dp0`-relative paths, works from paths with spaces, starts minimised, and exits immediately.
- `README.txt` is one page: unblock, extract, double-click, setup check, where results go.
- The zip stays under 45 MB.

**Acceptance.**
- On a clean Windows VM or runner without Node installed: extract to a path with spaces, run the `.cmd`, the app window appears (headed run in CI, or the server responds when the window is suppressed), and preflight passes against the runner's Chrome.
- No admin prompt appears.
- The pipeline can land early with a stub `main.ts`. It is finalised after WP11.

---

## WP13: Field calibration on the friend's PC (needs a person)

**Goal.** Confirm the assumptions that can only be checked on the friend's machine and network, before the first real run.

**Steps.**
1. In the friend's Chrome, open `chrome://extensions` and confirm the rank extension's ID is `ehgbmeaekkaeajmapeefcolejlaamdip` and its version. If it differs, record the real one, update `extension.store_id`, and repeat the source review in [evidence/rank-extension.md](evidence/rank-extension.md).
2. Run the Setup check. Record the Chrome version, any policy blocks, and the extension copy path.
3. With the friend's normal browser, the extension active and their usual Google domain, save 6 to 10 results pages ("Save page as, webpage complete"). Include queries that show text ads, a map pack, a featured snippet if any, and a page 2. Record which items the extension numbered. Anonymise the pages and add them as fixtures (WPF guide).
4. Update the counting rules table in the design. In particular, mark ads, map pack and featured snippet as verified one way or the other. Adjust `serp.result_selector` if needed.
5. Set the config to the friend's conventions: `google.domain`, `hl` and `gl`, `output.not_found_value`, the canary keyword.
6. First real run on 30 rows at the defaults with the friend present. Compare 10 rows against a manual check. Record the captcha metrics and add them to `history.csv`. Only then run a full sheet.

**Acceptance.** The design's "Unverified" rows are resolved and a fixtures pull request has landed. A 30-row field run report is posted (outcomes, captchas per 100 loads, rows per minute, manual-check agreement 10/10 or the discrepancies explained).
