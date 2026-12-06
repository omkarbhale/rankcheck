# rankcheck interfaces

These are the contracts shared by the work packages in [work-packages.md](work-packages.md). They live in `src/contracts/*.ts`, all exported from `src/contracts/index.ts`. They are types only, with no logic, except `rowKeyId` and the two error classes. Values that a module implements (`LIVE_KEYS`, `SERP_ANALYSE_SOURCE`, `SERP_DECORATE_SOURCE`) are exported by that module, and the contracts give their types. Every other package imports them from there and builds against fakes of the others. Changing a contract after WP0 means changing this file and `src/contracts` in the same pull request, and telling the packages that consume it.

The code is TypeScript limited to erasable syntax: no `enum`, no `namespace`, no parameter properties. Node 24 runs the sources directly, and esbuild bundles them for release. Times are ISO-8601 strings in UTC unless stated otherwise. Row numbers are the 1-based Excel row numbers.

## Repository layout

```
src/contracts/     WP0   types below, nothing else
src/config/        WP1
src/workbook/      WP2
src/journal/       WP3
src/browser/       WP4
src/serp/          WP5   page script source + Node-side helpers
src/policy/        WP6
src/engine/        WP7
src/handoff/       WP8   server side
src/metrics/       WP9
src/server/        WP10
src/app/           WP11  the application: wiring, workbook saving, history.csv, found-rate watch, setup actions
ui/                WP10  static files (ui/handoff-view.js is WP8's)
test/fake-google/  WPF
test/fixtures/     WPF (SERP HTML), WP2 (workbooks)
src/main.ts        WP11
test/e2e/          WP11
packaging/         WP12
```

## Config (`contracts/config.ts`)

`Config` mirrors [config.md](config.md) one-to-one: one interface per TOML section, with the same key names in snake_case and the same types. String enums are union types, for example `type MatchMode = 'host' | 'host-exact' | 'extension-text'`. WP1 owns the schema and the values. Every other package receives a fully resolved `Config`, with defaults filled in and `%VAR%` and empty paths expanded, and never reads the file.

```ts
/** Every property optional, recursively. Arrays are replaced whole, never merged element by element. */
export type DeepPartial<T> = T extends readonly unknown[]
  ? T
  : T extends object
    ? { [K in keyof T]?: DeepPartial<T[K]> }
    : T;

export interface ConfigUpdateOptions { runActive?: boolean }  // a run is active, so only live keys may change
export interface ConfigStore {
  get(): Config;                                         // current effective config
  // validates; throws ConfigError with per-key messages. A key's value is replaced whole (google.extra_params too).
  update(patch: DeepPartial<Config>, by: 'ui' | 'file', options?: ConfigUpdateOptions): Config;
  onChange(listener: (next: Config, changedKeys: string[]) => void): () => void;
  save(): Promise<void>;                                 // writes config.toml with comments regenerated from the schema
}
export type LiveKeys = readonly string[];                // type of LIVE_KEYS (src/config): e.g. 'pacing.min_gap_s' — changeable during a run
```

## Errors (`contracts/errors.ts`)

```ts
export class ConfigError extends Error {                 // name 'ConfigError'
  readonly errors: Record<string, string>;               // message per dotted config key, e.g. 'pacing.min_gap_s'
  constructor(errors: Record<string, string>);
}
export class WorkbookLockedError extends Error {         // name 'WorkbookLockedError'
  readonly path: string;                                 // the workbook that could not be replaced
  constructor(path: string, options?: ErrorOptions);
}
```

## Rows and results (`contracts/rows.ts`)

```ts
export type RowStatus = 'FOUND' | 'NOT_IN_TOP_20' | 'FAILED' | 'SKIPPED';
export type FailureReason =
  | 'captcha-timeout' | 'hard-block' | 'storm-stop' | 'layout-changed' | 'unexpected-page'
  | 'navigation-error' | 'extension-missing' | 'stopped-by-user' | 'internal-error';
export type SkipReason = 'empty-keyword' | 'invalid-url' | 'has-ranking' | 'excluded';

export interface RowKey { sheet: string; row: number; keyword: string; domain: string | null }
export const rowKeyId = (k: RowKey): string =>           // stable string id; a null domain reads 'null'
  `${k.sheet}\u0000${k.row}\u0000${k.keyword}\u0000${k.domain}`;

export interface InputRow {
  key: RowKey;
  url: string;                                           // raw cell text
  existingRanking: string | number | null;
}

export interface MatchedResult {
  page: 1 | 2;
  positionOnPage: number;                                // 1-based among numbered items on that page
  builtinRank: number;                                   // start + position
  extensionRank: number | null;                          // data-rank read from the page, if the extension numbered it
  extensionHighlightRank: number | null;                 // first item the extension highlighted on this page, if any
  shownUrl: string;                                      // <cite> text, or direct href when available
  title: string;
}

export interface PageRecord {
  page: 1 | 2;
  serpUrl: string;
  loadedAt: string;
  loadMs: number;
  kind: SerpKind;                                        // see serp.ts
  numberedCount: number;
  extensionActive: boolean;
  screenshot: string | null;                             // path relative to the run folder
  notes: string[];                                       // e.g. 'corrected-query: …'
}

export interface RowResult {
  key: RowKey;
  status: RowStatus;
  rank: number | null;                                   // what goes into the ranking column when FOUND
  rankSource: 'extension' | 'builtin' | null;
  match: MatchedResult | null;
  pages: PageRecord[];
  checkedAt: string | null;                              // time of the decisive page
  attempt: number;                                       // 1-based
  failure?: FailureReason;
  skip?: SkipReason;
  notes: string[];
}
```

## SERP analysis (`contracts/serp.ts`)

```ts
export type SerpKind = 'results' | 'no-results' | 'captcha' | 'consent' | 'hard-block' | 'unexpected';

export interface SerpItem {
  index: number;                                         // 0-based among result_selector matches
  builtinRank: number;
  extensionRank: number | null;                          // parsed data-rank, null if absent
  extensionHighlighted: boolean;                         // has class serptrends-item
  shownUrl: string;
  host: string | null;                                   // lower-case host parsed from shownUrl/href, without 'www.'
  title: string;
  text: string;                                          // innerText, for match mode 'extension-text' (trimmed to 2000 chars)
}

export interface SerpAnalysis {
  kind: SerpKind;
  start: number;
  items: SerpItem[];
  resultTitleCount: number;                              // '#rso a h3' count, for the layout guard
  extensionActive: boolean;                              // any item carries data-rank + serp-rank class
  nextPageHref: string | null;
  correctedQuery: string | null;
}

export interface SerpPageScriptOptions {
  resultSelector: string; startParam: string; nextLinkSelector: string;
}
// Page-side: a self-contained function source string evaluated with Runtime.evaluate.
export type SerpAnalyseSource = string;                  // type of SERP_ANALYSE_SOURCE (src/serp): (opts: SerpPageScriptOptions) => SerpAnalysis
export type SerpDecorateSource = string;                 // type of SERP_DECORATE_SOURCE (src/serp): (d: Decoration) => void : highlight, banner, fallback numbers
export interface Decoration {
  highlightIndex: number | null;
  banner: string | null;
  fallbackNumbers: { resultSelector: string; start: number; label: string } | null;
}
// Node-side, pure:
export type MatchTarget = (items: SerpItem[], domain: string, mode: MatchMode) => SerpItem | null;
export type DomainOf = (rawUrl: string) => string | null;   // 'https://www.Example.com/x' -> 'example.com'
```

## Browser session (`contracts/browser.ts`)

```ts
export interface LaunchResult { chromePath: string; chromeVersion: string; extension: ExtensionState }
export interface ExtensionState { loaded: boolean; id: string | null; version: string | null; error?: string }

export interface BrowserSession {
  launch(cfg: Config): Promise<LaunchResult>;            // headless worker, pipe, prefs, extension load
  setSiteList(domains: string[]): Promise<void>;         // seeds the extension's chrome.storage.sync
  openTab(): Promise<SearchTab>;
  relaunchHeaded(url: string): Promise<SearchTab>;       // hand-off fallback
  close(): Promise<void>;
  onDisconnected(listener: () => void): () => void;
}

export interface NavOutcome { finalUrl: string; httpStatus: number | null; loadMs: number; error?: string }

export interface SearchTab {
  readonly id: string;
  navigate(url: string, referrer?: string): Promise<NavOutcome>;    // enforces the navigation allowlist
  settle(cfg: Config): Promise<void>;                    // network quiet + extension numbers present (bounded)
  analyse(opts: SerpPageScriptOptions): Promise<SerpAnalysis>;
  decorate(d: Decoration): Promise<void>;
  screenshot(absPath: string, s: Config['screenshot']): Promise<void>;
  setBlockedDomains(domains: string[]): Promise<void>;   // + Google click redirectors, always
  cdp(): CdpSessionLike;                                 // raw session for the hand-off bridge
  close(): Promise<void>;
}

export interface CdpSessionLike {
  send(method: string, params?: object): Promise<any>;
  on(event: string, listener: (params: any) => void): void;
  off(event: string, listener: (params: any) => void): void;
}

export interface PreflightCheck { id: string; ok: boolean; detail: string; fix?: string }
export type Preflight = (cfg: Config) => Promise<PreflightCheck[]>;
```

## Policy (`contracts/policy.ts`)

The policy is pure. It takes a `Clock` and an `Rng` so tests can control time and randomness, and it makes no I/O.

```ts
export interface Clock { now(): number; sleep(ms: number, signal?: AbortSignal): Promise<void> }
export interface Rng { next(): number }                  // [0,1)

export type SlotKind = 'page1' | 'page2' | 'canary';
export type PolicyInput =
  | { t: 'page-loaded'; kind: SerpKind; at: number }
  | { t: 'captcha-solved'; at: number; waitedMs: number }
  | { t: 'captcha-timeout'; at: number }
  | { t: 'canary'; ok: boolean; at: number }
  | { t: 'row-finished'; status: RowStatus; at: number };

export type PolicyState =
  | { s: 'ready' }
  | { s: 'waiting-gap'; untilMs: number }
  | { s: 'break'; untilMs: number }
  | { s: 'cooldown'; untilMs: number; reason: 'captcha' }
  | { s: 'outside-hours'; untilMs: number }
  | { s: 'session-cap' }
  | { s: 'stopped'; reason: 'storm' | 'hard-block' | 'canary'; resumeNotBeforeMs: number };

export interface Policy {
  acquireSlot(kind: SlotKind, signal: AbortSignal): Promise<void>;  // resolves when a page load may start
  report(input: PolicyInput): PolicyDecision;
  state(): PolicyState;
  canResume(nowMs: number): { ok: true } | { ok: false; untilMs: number; reason: string };
  reconfigure(cfg: Config): void;                        // live keys
  startSession(): void;                                  // a new run session: resets per-session counts and drops an expired stop
}
export type PolicyDecision = { action: 'continue' } | { action: 'pause-all'; reason: string } | { action: 'stop-run'; reason: 'storm' | 'hard-block' | 'canary'; resumeNotBeforeMs: number };
```

One policy lives as long as the application. `reconfigure` is called for live setting changes as well as before a session, so it resets nothing. The engine calls `startSession` once when a session starts: that resets the `max_searches_per_session` count and drops a stop whose `resumeNotBeforeMs` has passed. Gaps, breaks, cooldown, backoff, the captcha history and the canary misses carry over, so stopping and starting again skips no rule.

## Hand-off (`contracts/handoff.ts`)

```ts
export type AttentionReason = 'captcha' | 'consent' | 'unexpected-page';
export type AttentionOutcome = 'resolved' | 'timeout' | 'stopped';

export interface AttentionBroker {                       // implemented by the engine, used by workers
  request(tab: SearchTab, reason: AttentionReason, signal: AbortSignal): Promise<AttentionOutcome>;
}

export interface HandoffBridge {                         // WP8, server side
  start(tab: SearchTab, channel: HandoffChannel): Promise<void>;   // screencast on, input forwarding on
  stop(): Promise<void>;
}
export interface HandoffChannel { send(msg: HandoffServerMsg): void; onMessage(l: (m: HandoffClientMsg) => void): () => void }

// WebSocket messages (topic 'handoff')
export type HandoffServerMsg =
  | { type: 'frame'; seq: number; jpegBase64: string; meta: { deviceWidth: number; deviceHeight: number; offsetTop: number; pageScaleFactor: number; scrollOffsetX: number; scrollOffsetY: number } }
  | { type: 'ended'; outcome: AttentionOutcome };
export type HandoffClientMsg =
  | { type: 'ack'; seq: number }
  | { type: 'mouse'; action: 'move' | 'down' | 'up' | 'wheel'; x: number; y: number; button: 'left' | 'middle' | 'right' | 'none'; clickCount: number; deltaX?: number; deltaY?: number; modifiers: number }
  | { type: 'key'; action: 'down' | 'up'; key: string; code: string; text?: string; modifiers: number }
  | { type: 'text'; text: string }
  | { type: 'reload' } | { type: 'open-visible' };
// x, y are in frame pixels; the bridge maps them to CSS pixels using the last frame's meta.
// An ack counts for its frame and every earlier one. seq 0 (frames start at 1) asks for the newest frame again.

/** WP8, client side: the UI page's end of the channel, the mirror of HandoffChannel. */
export interface HandoffViewChannel {
  send(msg: HandoffClientMsg): void;
  onMessage(l: (m: HandoffServerMsg) => void): () => void;
}

/** `mountHandoffView` of ui/handoff-view.js. Returns the function that unmounts the view. */
export type MountHandoffView = (canvas: HTMLCanvasElement, channel: HandoffViewChannel) => () => void;
```

## Journal (`contracts/journal.ts`)

This is the single source of truth. There is one JSON object per line, `fsync`ed on `row-finished`.

```ts
export type JournalEvent = { at: string } & (
  | { t: 'run-created'; runId: string; input: { fileName: string; sha256: string; sheet: string }; columns: ColumnMap; appVersion: string }
  | { t: 'session-started'; sessionId: string; config: Config; chromeVersion: string; extension: ExtensionState }
  | { t: 'config-changed'; keys: string[]; config: Config }
  | { t: 'row-started'; rowId: string; attempt: number }
  | { t: 'page-loaded'; rowId: string | null; page: 1 | 2; kind: SerpKind; loadMs: number; numberedCount: number; extensionActive: boolean; slot: SlotKind }
  | { t: 'attention'; reason: AttentionReason; rowId: string | null }
  | { t: 'attention-ended'; outcome: AttentionOutcome; waitedMs: number }
  | { t: 'row-finished'; result: RowResult }
  | { t: 'policy'; state: PolicyState }
  | { t: 'canary'; ok: boolean; rank: number | null }
  | { t: 'run-state'; state: 'running' | 'paused' | 'stopped' | 'finished'; by: 'user' | 'policy' | 'error'; reason?: string }
  | { t: 'workbook-saved'; rows: number } | { t: 'workbook-save-failed'; error: string }
  | { t: 'session-ended' });

export interface Journal {
  append(e: JournalEvent): Promise<void>;
  readAll(): AsyncIterable<JournalEvent>;
}
export interface RunState {                              // fold of the journal
  runId: string; latest: Map<string, RowResult>; inProgress: Set<string>; attempts: Map<string, number>;
}
export type FoldJournal = (events: Iterable<JournalEvent>) => RunState;
export type CarryOver = (previous: RunState, rows: InputRow[]) => Map<string, RowResult>;  // reuse results whose key is unchanged
```

## Workbook (`contracts/workbook.ts`)

```ts
export interface ColumnMap { keyword: string; url: string; ranking: string | null; headerRow: number }  // column letters
export interface WorkbookInfo {
  sheets: string[];
  detected: Record<string, Partial<ColumnMap>>;          // per sheet
  rowCount: Record<string, number>;
  warnings: string[];                                    // charts, pivots, macros, merged cells in mapped columns…
}
export interface WorkbookIO {
  // cfg: header_row and the configured columns override auto-detection; without it, row 1 and auto-detection
  inspect(bytes: Uint8Array, fileName: string, cfg?: Config['input']): Promise<WorkbookInfo>;
  readRows(bytes: Uint8Array, sheet: string, map: ColumnMap, cfg: Config['input']): Promise<InputRow[]>;
  writeFilled(inputBytes: Uint8Array, sheet: string, map: ColumnMap, results: Iterable<RowResult>, cfg: Config['output'], outPath: string): Promise<void>;
  // writes to outPath + '.tmp' then renames; throws WorkbookLockedError when Windows reports EBUSY/EPERM
}
```

## Metrics (`contracts/metrics.ts`)

```ts
export interface MetricsSnapshot {
  window: 'run' | 'last10m';
  rowsDone: number; rowsPerMin: number;
  pageLoads: number; pageLoadsPerMin: number; pageLoadsPerRow: number;
  captchas: number; captchasPer100Loads: number; captchasPerMin: number; captchasPerHour: number;
  loadsBetweenCaptchas: { last: number | null; mean: number | null };
  solveMs: { median: number | null; max: number | null }; waitingForPersonMs: number;
  breaks: number; cooldowns: number; backoffs: number; storms: number; hardBlocks: number;
  outcomes: Record<RowStatus, number>; failuresByReason: Partial<Record<FailureReason, number>>;
  loadMs: { p50: number | null; p90: number | null };
  numberedPerPageMedian: number | null; extensionAgreement: number | null; highlightAgreement: number | null;
  gapS: { mean: number | null; p10: number | null; p90: number | null; configuredMin: number; configuredMax: number };
  canary: { checks: number; misses: number; last: boolean | null };
  etaMs: number | null;
}
export interface MinuteBucket { minute: string; pageLoads: number; captchas: number; state: 'running' | 'break' | 'cooldown' | 'paused' }
export type ComputeMetrics = (events: Iterable<JournalEvent>, nowMs: number, remainingRows?: number) => { run: MetricsSnapshot; last10m: MetricsSnapshot; minutes: MinuteBucket[] };
export type HistoryLine = (events: Iterable<JournalEvent>) => Record<string, string | number>;   // one CSV row per session
```

What the figures mean:

- `remainingRows` is the number of rows still to search (the engine's `pending` plus `in-progress`). The journal does not record it, so without it `etaMs` is `null`. `etaMs` is running time: it uses the running time per searched row over the last 60 minutes of running, breaks and captcha waits included.
- Running time, the base of every per-minute and per-hour rate, is session time without pauses and without waiting for the allowed hours. `captchasPerHour` is `captchasPerMin × 60`.
- `rowsDone` and `outcomes` count each row once, by its latest result. `rowsPerMin` leaves out skipped rows. `pageLoads` includes canary loads and failed navigations; `pageLoadsPerRow` leaves out canary loads.
- `loadsBetweenCaptchas` counts page loads from one captcha to the next, so two captchas in a row count 1.
- `gapS` measures from the latest earlier start or end of a load to the start of the next page-1 or canary load, leaving out gaps with a break, cooldown, pause, hand-off or session boundary. Backoff gaps stay in. The start is estimated as the `page-loaded` time less `loadMs`, so settle time adds to the gap.
- `highlightAgreement` is the share of searched rows with an active extension whose notes have no `extension-highlight-differs` entry.
- `minutes` has one bucket per UTC minute a session touches, with the state that covered most of it; `paused` includes hand-offs and waiting for the allowed hours.
- `HistoryLine` describes the last session in the events it is given, with the settings that session started with.

## Engine (`contracts/engine.ts`)

```ts
export type RunPhase = 'idle' | 'running' | 'pausing' | 'paused' | 'attention' | 'stopping' | 'stopped' | 'finished';
export interface EngineStatus {
  phase: RunPhase; policy: PolicyState; runId: string | null;
  counts: Record<RowStatus | 'pending' | 'in-progress', number>;
  current: { rowId: string; page: 1 | 2; step: string }[];
  attention: { reason: AttentionReason; sinceMs: number } | null;
  message: string | null;                                // human-readable banner text
}
export interface RunEngine {
  open(runFolder: string, rows: InputRow[], resume: Map<string, RowResult>): Promise<void>;
  start(): Promise<void>; pause(): Promise<void>; resume(): Promise<{ ok: boolean; reason?: string }>; stop(): Promise<void>;
  retryFailed(): Promise<number>;
  status(): EngineStatus;
  onStatus(l: (s: EngineStatus) => void): () => void;
  onRowFinished(l: (r: RowResult) => void): () => void;
}
```

## Setup actions (`contracts/setup.ts`)

What the Setup check screen can do, beyond showing the checks. The application implements it and the server serves it.

```ts
export interface SetupInfo {
  extension: { folder: string; custom: boolean; version: string | null; inChrome: string | null };
  profileDir: string;
}
export interface SetupResult { ok: boolean; message: string }   // what was done, or why not, for the person
export interface SetupActions {
  info(): Promise<SetupInfo>;
  copyExtension(): Promise<SetupResult>;                 // from the person's own Chrome, which is only read
  downloadExtension(): Promise<SetupResult>;             // from the Web Store: only after a click
  useExtensionFolder(folder: string): Promise<SetupResult>;   // copies a chosen unpacked extension
  resetProfile(): Promise<SetupResult>;                  // sets the worker profile aside
  // One search in the worker profile. A consent page or captcha calls `waiting` and is shown over `channel`.
  consent(channel: HandoffChannel, signal: AbortSignal, waiting: () => void): Promise<SetupResult>;
}
```

- `folder` is `extension.path`, and `custom` says it is not the default folder. The three ways of filling the folder write to the default folder only, and are refused when `custom` is true.
- `resetProfile` renames the worker profile to `<profile>.old-<time>` and deletes nothing. It refuses a folder that does not look like a Chrome profile, and the person's own Chrome data.
- `consent` is refused while a storm or hard-block cooldown holds, and its page load is reported to the policy.

## Local server API (`contracts/api.ts`)

The `POST /api/setup/*` actions answer 409 while a run is active, the setup check runs or another setup action runs, and a run does not start or resume while one runs.

The server listens on `127.0.0.1` only and answers 403 to a `Host` other than `127.0.0.1:<port>` or `localhost:<port>`. All requests under `/api` and `/runs` carry the header `x-rankcheck-token: <token>`; without it they get 401. The static UI files need no token, because a browser cannot send one when it opens the page. The WebSocket passes the token as `?token=`. Bodies are JSON unless stated otherwise. A 4xx or 5xx response is `{ error }`, except for `PUT /api/config`'s `{ errors }`.

| Method and path | Body, then response |
|---|---|
| `GET /api/state` | `EngineStatus` plus `{ run: { runId, folder, fileName, sheet } \| null }` |
| `POST /api/workbook` | raw bytes, header `x-file-name` (percent-encoded UTF-8) → `{ uploadId, info: WorkbookInfo, resumeCandidates: { runId, folder, finished, total, createdAt, sheet, sameInput }[] }` |
| `GET /api/workbook/guide` | → `WorkbookGuide`: the headerRow, the header names each column accepts (from the detection rules) and any configured override, the sheet setting, skip-filled-rankings, the added ranking header |
| `GET /api/workbook/template` | → an `.xlsx` sample (header row, one example row that is skipped), shaped by the `[input]` settings so it loads as is |
| `POST /api/preview` | `{ uploadId, sheet, columns: ColumnMap }` → `{ headers, rows: InputRow[], total, toSearch, domains, estimateMs }` |
| `POST /api/run` | `{ uploadId, sheet, columns: ColumnMap, mode: 'new' \| 'resume' \| 'carry-over', runId? }` → `{ runId, total, estimateMs }` |
| `POST /api/run/start`, `/pause`, `/resume`, `/stop`, `/retry-failed` | none → `{ ok, reason? }` |
| `GET /api/rows?status=&offset=&limit=` | → `{ total, rows: (InputRow & { result: RowResult \| null })[] }` |
| `GET /api/metrics` | → `ComputeMetrics` output for the open run |
| `GET /api/history` | → `history.csv` as JSON rows |
| `GET /api/config`, `PUT /api/config` | `DeepPartial<Config>` → `Config` or `{ errors }`; `PUT` also saves config.toml |
| `GET /api/config/schema` | → `{ settings: SettingInfo[], warnings }`, from which the Settings screen is built |
| `GET /api/preflight` | → `PreflightCheck[]`; 409 while a run is active or a setup action is running |
| `GET /api/setup` | → `SetupInfo` plus `{ consentWaiting }` |
| `POST /api/setup/copy-extension`, `/download-extension`, `/reset-profile` | none → `SetupResult` |
| `POST /api/setup/extension-folder` | `{ folder }` → `SetupResult` |
| `POST /api/setup/consent` | none → `SetupResult` at once; progress follows on the WebSocket (topic `setup`), the page on topic `handoff` |
| `POST /api/setup/consent/cancel` | none → `{ ok, reason? }` |
| `POST /api/open-folder` | → `{ ok, reason? }`; opens the run folder in Explorer |
| `POST /api/focus` | → `{ ok, reason? }`; brings the app window forward, reopening it if it was closed (used by a second start) |
| `POST /api/quit` | → `{ ok }`, then stops the run and exits |
| `GET /runs/<runId>/screenshots/<file>` | the image |
| `WS /ws` | server→client `{ topic: 'status', data: EngineStatus }`, `{ topic: 'row', data: RowResult }`, `{ topic: 'log', data: { at, level, text } }`, `{ topic: 'handoff', data: HandoffServerMsg }`, `{ topic: 'setup', data: SetupEvent }`; client→server `{ topic: 'handoff', data: HandoffClientMsg }` |

The same bodies and messages as types:

```ts
export type StateResponse = EngineStatus & { run: { runId: string; folder: string; fileName: string; sheet: string } | null };
export interface ResumeCandidate { runId: string; folder: string; finished: number; total: number; createdAt: string;
  sheet: string; sameInput: boolean }   // sameInput: same bytes ('resume'), else an edited sheet ('carry-over')
export interface WorkbookUploadResponse { uploadId: string; info: WorkbookInfo; resumeCandidates: ResumeCandidate[] }
export interface PreviewRequest { uploadId: string; sheet: string; columns: ColumnMap }
export interface PreviewResponse { headers: { keyword: string; url: string; ranking: string }; rows: InputRow[];
  total: number; toSearch: number; domains: { domain: string; rows: number }[]; estimateMs: number }
export interface RunRequest { uploadId: string; sheet: string; columns: ColumnMap; mode: 'new' | 'resume' | 'carry-over'; runId?: string }
export interface RunResponse { runId: string; total: number; estimateMs: number }
export interface ActionResponse { ok: boolean; reason?: string }
export interface RowsResponse { total: number; rows: (InputRow & { result: RowResult | null })[] }
export type MetricsResponse = ReturnType<ComputeMetrics>;
export type HistoryResponse = Record<string, string>[];
export type ConfigPatchRequest = DeepPartial<Config>;
export type ConfigResponse = Config | { errors: Record<string, string> };
export interface SettingInfo { section: string; key: string; type: 'string' | 'path' | 'boolean' | 'integer' | 'number'
  | 'enum' | 'enum-list' | 'string-list' | 'path-list' | 'string-table';
  default: unknown; description: string; live: boolean; min?: number; max?: number; values?: string[] }
export interface ConfigSchemaResponse { settings: SettingInfo[]; warnings: string[] }
export type PreflightResponse = PreflightCheck[];
export type SetupResponse = SetupInfo & { consentWaiting: boolean };
export interface SetupFolderRequest { folder: string }
export type SetupEvent = { state: 'waiting' } | ({ state: 'ended' } & SetupResult);
export type WsServerMsg =
  | { topic: 'status'; data: EngineStatus }
  | { topic: 'row'; data: RowResult }
  | { topic: 'log'; data: { at: string; level: Config['log']['level']; text: string } }
  | { topic: 'handoff'; data: HandoffServerMsg }
  | { topic: 'setup'; data: SetupEvent };
export type WsClientMsg = { topic: 'handoff'; data: HandoffClientMsg };
export interface ErrorResponse { error: string }
```
