// Stand-ins for what the server is given, for its tests and the demo: a scripted RunEngine that writes a journal
// and asks for help once, a worker tab for the real hand-off bridge, and a small workbook.
import { copyFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import ExcelJS from 'exceljs';
import type {
  CdpSessionLike,
  EngineStatus,
  HandoffBridge,
  InputRow,
  JournalEvent,
  PageRecord,
  PreflightCheck,
  RowResult,
  RunEngine,
  RunPhase,
  SearchTab,
  SetupActions,
} from '../contracts/index.ts';
import { rowKeyId } from '../contracts/index.ts';
import type { EngineContext } from './runs.ts';

export const FAKE_FRAME = new URL('./testdata/fake-captcha.jpg', import.meta.url);
/** Where the button is on that 800x500 picture. */
export const FAKE_BUTTON = { x: 250, y: 220, width: 300, height: 70 };

/** A worker tab showing the fake captcha: a click on its button solves it. For the real hand-off bridge. */
export function fakeCaptchaTab(): { tab: SearchTab; solved: Promise<void>; clicks: { x: number; y: number }[] } {
  const listeners = new Map<string, Set<(params: any) => void>>();
  const clicks: { x: number; y: number }[] = [];
  let solve = (): void => {};
  const solved = new Promise<void>((resolve) => (solve = resolve));
  const emit = async (): Promise<void> => {
    const data = (await readFile(FAKE_FRAME)).toString('base64');
    const metadata = {
      deviceWidth: 800,
      deviceHeight: 500,
      offsetTop: 0,
      pageScaleFactor: 1,
      scrollOffsetX: 0,
      scrollOffsetY: 0,
    };
    for (const listener of listeners.get('Page.screencastFrame') ?? []) listener({ data, metadata, sessionId: 1 });
  };
  const cdp: CdpSessionLike = {
    async send(method, params: any) {
      if (method === 'Page.startScreencast') setImmediate(() => void emit());
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') {
        const { x, y } = params as { x: number; y: number };
        clicks.push({ x, y });
        const inside = (v: number, from: number, size: number) => v >= from && v <= from + size;
        if (inside(x, FAKE_BUTTON.x, FAKE_BUTTON.width) && inside(y, FAKE_BUTTON.y, FAKE_BUTTON.height)) solve();
      }
      return {};
    },
    on: (event, listener) => void listeners.set(event, (listeners.get(event) ?? new Set()).add(listener)),
    off: (event, listener) => void listeners.get(event)?.delete(listener),
  };
  const tab = { id: 'fake', cdp: () => cdp } as unknown as SearchTab;
  return { tab, solved, clicks };
}

/**
 * Setup actions that only note what was asked. The consent page waits for `answer` or a cancel; with a `bridge` it is
 * also streamed, as the fake captcha, and a click on its button answers it.
 */
export function fakeSetup(options: { bridge?: HandoffBridge } = {}) {
  const calls: string[] = [];
  let release: () => void = () => {};
  const done = (what: string) => async () => {
    calls.push(what);
    return { ok: true, message: `did ${what}` };
  };
  const actions: SetupActions = {
    info: async () => ({
      extension: { folder: 'ext', custom: false, version: null, inChrome: '0.8.1' },
      profileDir: 'profile',
    }),
    copyExtension: done('copy'),
    downloadExtension: done('download'),
    useExtensionFolder: async (folder) => {
      throw new Error(`not an unpacked extension: ${folder}`);
    },
    resetProfile: done('reset'),
    async consent(channel, signal, waiting) {
      const fake = fakeCaptchaTab();
      waiting();
      await options.bridge?.start(fake.tab, channel);
      const answered = await new Promise<boolean>((resolve) => {
        signal.addEventListener('abort', () => resolve(false));
        release = () => resolve(true);
        if (options.bridge) void fake.solved.then(() => resolve(true));
      });
      await options.bridge?.stop();
      if (options.bridge) channel.send({ type: 'ended', outcome: answered ? 'resolved' : 'stopped' });
      return answered ? { ok: true, message: 'Answered.' } : { ok: false, message: 'Cancelled.' };
    },
  };
  return { calls, actions, answer: () => release() };
}

export interface FakeEngineOptions {
  bridge: HandoffBridge;
  /** How long each step of a row takes. */
  stepMs?: number;
  /** The captcha appears while searching this row (0-based among the rows searched); null for never. */
  attentionAt?: number | null;
}

type Body = JournalEvent extends infer E ? (E extends JournalEvent ? Omit<E, 'at'> : never) : never;

/** Rows end in turn: found on page 1, not in the top 20, found on page 2, failed. */
export class FakeEngine implements RunEngine {
  readonly #context: EngineContext;
  readonly #options: FakeEngineOptions;
  #folder = '';
  #rows: InputRow[] = [];
  #queue: InputRow[] = [];
  #results = new Map<string, RowResult>();
  #phase: RunPhase = 'idle';
  #policy: EngineStatus['policy'] = { s: 'ready' };
  #current: EngineStatus['current'] = [];
  #attention: EngineStatus['attention'] = null;
  #message: string | null = null;
  #stop = new AbortController();
  #loop: Promise<void> | null = null;
  #wake: () => void = () => {};
  #searched = 0;
  #statusListeners = new Set<(s: EngineStatus) => void>();
  #rowListeners = new Set<(r: RowResult) => void>();
  /** What was asked of the engine, in order. */
  readonly calls: string[] = [];

  constructor(context: EngineContext, options: FakeEngineOptions) {
    this.#context = context;
    this.#options = options;
  }

  async open(runFolder: string, rows: InputRow[], resume: Map<string, RowResult>): Promise<void> {
    this.calls.push('open');
    this.#folder = runFolder;
    this.#rows = rows;
    this.#results = new Map(resume);
    this.#queue = rows.filter((row) => !resume.has(rowKeyId(row.key)));
    this.#emit();
  }

  async start(): Promise<void> {
    this.calls.push('start');
    if (this.#loop) return;
    this.#stop = new AbortController();
    this.#phase = 'running';
    this.#message = null;
    await this.#write({
      t: 'session-started',
      sessionId: `s-${Date.now()}`,
      config: {
        pacing: { min_gap_s: 12, max_gap_s: 30, break_every_min: 40, break_every_max: 80 },
        concurrency: { tabs: 1 },
        captcha: { backoff_factor: 1.5, backoff_searches: 30 },
      } as never,
      chromeVersion: '158.0.0.0',
      extension: { loaded: true, id: 'fake', version: '0.8.1' },
    });
    await this.#write({ t: 'run-state', state: 'running', by: 'user' });
    this.#emit();
    this.#loop = this.#run().finally(() => (this.#loop = null));
  }

  async pause(): Promise<void> {
    this.calls.push('pause');
    if (this.#phase !== 'running') return;
    this.#phase = 'paused';
    this.#message = 'Paused by you';
    await this.#write({ t: 'run-state', state: 'paused', by: 'user' });
    this.#emit();
  }

  async resume(): Promise<{ ok: boolean; reason?: string }> {
    this.calls.push('resume');
    if (this.#phase !== 'paused') return { ok: false, reason: 'the run is not paused' };
    this.#phase = 'running';
    this.#message = null;
    await this.#write({ t: 'run-state', state: 'running', by: 'user' });
    this.#emit();
    this.#wake();
    return { ok: true };
  }

  async stop(): Promise<void> {
    this.calls.push('stop');
    if (!this.#loop) return;
    this.#stop.abort();
    this.#wake();
    await this.#loop;
  }

  async retryFailed(): Promise<number> {
    this.calls.push('retry-failed');
    const failed = this.#rows.filter((row) => this.#results.get(rowKeyId(row.key))?.status === 'FAILED');
    for (const row of failed) this.#results.delete(rowKeyId(row.key));
    this.#queue.push(...failed);
    if (failed.length > 0 && !this.#loop) this.#phase = 'stopped';
    this.#emit();
    return failed.length;
  }

  status(): EngineStatus {
    const counts = { FOUND: 0, NOT_IN_TOP_20: 0, FAILED: 0, SKIPPED: 0, pending: 0, 'in-progress': 0 };
    const inProgress = new Set(this.#current.map((current) => current.rowId));
    for (const row of this.#rows) {
      const id = rowKeyId(row.key);
      const result = this.#results.get(id);
      if (inProgress.has(id)) counts['in-progress']++;
      else if (result) counts[result.status]++;
      else counts.pending++;
    }
    return {
      phase: this.#phase,
      policy: this.#policy,
      runId: this.#folder ? path.basename(this.#folder) : null,
      counts,
      current: this.#current,
      attention: this.#attention,
      message: this.#message,
    };
  }

  onStatus(l: (s: EngineStatus) => void): () => void {
    this.#statusListeners.add(l);
    return () => this.#statusListeners.delete(l);
  }

  onRowFinished(l: (r: RowResult) => void): () => void {
    this.#rowListeners.add(l);
    return () => this.#rowListeners.delete(l);
  }

  #emit(): void {
    const status = this.status();
    for (const listener of this.#statusListeners) listener(status);
  }

  async #write(body: Body): Promise<void> {
    await this.#context.journal.append({ at: new Date().toISOString(), ...body } as JournalEvent);
  }

  #sleep(ms: number): Promise<void> {
    const { signal } = this.#stop;
    return new Promise((resolve) => {
      if (signal.aborted) return resolve();
      const timer = setTimeout(done, ms);
      function done(): void {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      }
      signal.addEventListener('abort', done);
    });
  }

  async #run(): Promise<void> {
    const stepMs = this.#options.stepMs ?? 400;
    const { signal } = this.#stop;
    while (this.#queue.length > 0 && !signal.aborted) {
      if (this.#phase === 'paused') {
        await new Promise<void>((resolve) => (this.#wake = resolve));
        continue;
      }
      this.#policy = { s: 'waiting-gap', untilMs: Date.now() + stepMs };
      this.#emit();
      await this.#sleep(stepMs);
      if (signal.aborted) break;
      if ((this.#phase as RunPhase) !== 'running') continue;
      this.#policy = { s: 'ready' };
      await this.#row(this.#queue.shift()!, stepMs);
    }
    const stopped = signal.aborted;
    this.#phase = stopped ? 'stopped' : 'finished';
    this.#message = stopped ? 'Stopped' : 'Finished';
    this.#current = [];
    this.#policy = { s: 'ready' };
    await this.#write({ t: 'run-state', state: stopped ? 'stopped' : 'finished', by: 'user' });
    await this.#write({ t: 'session-ended' });
    this.#emit();
  }

  async #row(row: InputRow, stepMs: number): Promise<void> {
    const rowId = rowKeyId(row.key);
    const index = this.#searched++;
    const kind = index % 4; // found p1, not found, found p2, failed
    const skip = !row.key.keyword ? 'empty-keyword' : !row.key.domain ? 'invalid-url' : null;
    if (skip) return this.#finish(row, { status: 'SKIPPED', skip, pages: [] });
    await this.#write({ t: 'row-started', rowId, attempt: 1 });
    const pages: PageRecord[] = [];
    for (const page of kind === 0 || kind === 3 ? ([1] as const) : ([1, 2] as const)) {
      this.#current = [{ rowId, page, step: 'loading' }];
      this.#emit();
      await this.#sleep(stepMs);
      if (page === 1 && index === (this.#options.attentionAt ?? null)) await this.#askForHelp(rowId);
      if (this.#stop.signal.aborted) {
        this.#queue.unshift(row);
        this.#current = [];
        return;
      }
      await this.#write({
        t: 'page-loaded',
        rowId,
        page,
        kind: 'results',
        loadMs: 900 + 100 * (index % 5),
        numberedCount: 9,
        extensionActive: true,
        slot: page === 1 ? 'page1' : 'page2',
      });
      const screenshot = `screenshots/${String(row.key.row).padStart(4, '0')}-p${page}-row.jpg`;
      await mkdir(path.join(this.#folder, 'screenshots'), { recursive: true });
      await copyFile(FAKE_FRAME, path.join(this.#folder, screenshot));
      pages.push({
        page,
        serpUrl: `https://www.google.com/search?q=${encodeURIComponent(row.key.keyword)}`,
        loadedAt: new Date().toISOString(),
        loadMs: 900,
        kind: 'results',
        numberedCount: 9,
        extensionActive: true,
        screenshot,
        notes: [],
      });
    }
    if (kind === 3) return this.#finish(row, { status: 'FAILED', failure: 'navigation-error', pages: [] });
    if (kind === 1) return this.#finish(row, { status: 'NOT_IN_TOP_20', pages });
    const page = kind === 0 ? 1 : 2;
    const rank = page === 1 ? 1 + (index % 7) : 11 + (index % 7);
    return this.#finish(row, {
      status: 'FOUND',
      rank,
      rankSource: 'extension',
      pages: pages.filter((p) => p.page === page),
      match: {
        page,
        positionOnPage: rank - (page - 1) * 10,
        builtinRank: rank,
        extensionRank: rank,
        extensionHighlightRank: rank,
        shownUrl: `https://${row.key.domain} › page`,
        title: row.key.keyword,
      },
    });
  }

  async #finish(row: InputRow, part: Partial<RowResult> & Pick<RowResult, 'status' | 'pages'>): Promise<void> {
    const result: RowResult = {
      key: row.key,
      rank: null,
      rankSource: null,
      match: null,
      checkedAt: part.status === 'SKIPPED' ? null : new Date().toISOString(),
      attempt: 1,
      notes: [],
      ...part,
    };
    await this.#write({ t: 'row-finished', result });
    this.#results.set(rowKeyId(row.key), result);
    this.#current = [];
    for (const listener of this.#rowListeners) listener(result);
    this.#emit();
  }

  async #askForHelp(rowId: string): Promise<void> {
    const { bridge } = this.#options;
    const { channel } = this.#context;
    const { tab, solved } = fakeCaptchaTab();
    const sinceMs = Date.now();
    const before = this.#phase;
    this.#phase = 'attention';
    this.#attention = { reason: 'captcha', sinceMs };
    this.#message = 'Waiting for you (captcha)';
    // As the real engine does: the load that met the captcha, then the request for a person.
    const load = { loadMs: 700, numberedCount: 0, extensionActive: false, slot: 'page1' as const };
    await this.#write({ t: 'page-loaded', rowId, page: 1, kind: 'captcha', ...load });
    await this.#write({ t: 'attention', reason: 'captcha', rowId });
    this.#emit();
    await bridge.start(tab, channel);
    const stopped = new Promise<void>((resolve) => this.#stop.signal.addEventListener('abort', () => resolve()));
    await Promise.race([solved, stopped]);
    await bridge.stop();
    const outcome = this.#stop.signal.aborted ? 'stopped' : 'resolved';
    channel.send({ type: 'ended', outcome });
    await this.#write({ t: 'attention-ended', outcome, waitedMs: Date.now() - sinceMs });
    this.#attention = null;
    this.#message = null;
    this.#phase = before === 'attention' ? 'running' : before;
    this.#emit();
  }
}

export const FAKE_PREFLIGHT: PreflightCheck[] = [
  { id: 'chrome', ok: true, detail: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe (version 158.0)' },
  { id: 'pipe', ok: true, detail: 'connected over a pipe' },
  { id: 'extension', ok: true, detail: 'version 0.8.1 numbered 3 of 3 test results' },
  { id: 'screenshot', ok: true, detail: '48213 bytes' },
  { id: 'preloading', ok: true, detail: 'preloading is off in the worker profile' },
  { id: 'output', ok: true, detail: 'C:\\Users\\friend\\Documents\\rankcheck' },
  { id: 'disk', ok: true, detail: '120.4 GB free' },
];

/** A workbook with the friend's three columns. */
export async function sampleWorkbook(rows: number, sheetName = 'Sheet1'): Promise<Uint8Array> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(sheetName);
  sheet.addRow(['Keyword', 'URL', 'Ranking']);
  const topics = ['running shoes', 'trail shoes', 'marathon training', 'shoe size guide', 'waterproof trainers'];
  for (let i = 0; i < rows; i++) {
    sheet.addRow([`${topics[i % topics.length]} ${i + 1}`, 'https://www.example.com/', null]);
  }
  return new Uint8Array(await workbook.xlsx.writeBuffer());
}
