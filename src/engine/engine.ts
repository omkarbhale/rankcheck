// The run engine: queues rows, drives up to `concurrency.tabs` workers, applies the policy's decisions,
// hands captchas to the person and owns the run state. The journal is the record; this holds only what is live.
import { basename } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  AttentionBroker,
  AttentionOutcome,
  AttentionReason,
  BrowserSession,
  Clock,
  Config,
  ConfigStore,
  EngineStatus,
  FailureReason,
  HandoffBridge,
  HandoffChannel,
  InputRow,
  Journal,
  JournalEvent,
  LaunchResult,
  MatchTarget,
  Policy,
  PolicyDecision,
  PolicyInput,
  PolicyState,
  RowResult,
  RunEngine,
  RunPhase,
  SearchTab,
  SlotKind,
} from '../contracts/index.ts';
import { rowKeyId } from '../contracts/index.ts';
import { domainOf } from '../serp/match.ts';
import { Interrupted, localTime, searchRow, skipReason, type RowHost, type RowOutcome } from './row.ts';

export interface EngineDeps {
  browser: BrowserSession;
  /** One per application run: its captcha history must outlive a stop. */
  policy: Policy;
  bridge: HandoffBridge;
  /** The UI side of the hand-off. */
  channel: HandoffChannel;
  /** The journal of the run folder given to `open`. `run-created` and workbook events are written elsewhere. */
  journal: Journal;
  config: ConfigStore;
  matchTarget: MatchTarget;
  clock?: Clock;
}

type DistributiveOmit<T, K extends keyof any> = T extends unknown ? Omit<T, K> : never;
type JournalBody = DistributiveOmit<JournalEvent, 'at'>;
type StopRunReason = 'storm' | 'hard-block' | 'canary';
type Actor = 'user' | 'policy' | 'error';

const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms, signal) => delay(ms, undefined, { signal }),
};

const ATTENTION_POLL_MS = 1000;
const POLICY_SAMPLE_MS = 1000;

const STOP_MESSAGES: Record<string, string> = {
  storm: 'Stopped: captcha storm',
  'hard-block': 'Stopped: Google blocked this network',
  canary: 'Stopped: the domain may be filtered for this network',
  'session-cap': 'Stopped: the session search limit is reached',
};

const PAUSE_MESSAGES: Record<string, string> = {
  'layout-changed': 'Paused: Google changed its page layout. Update rankcheck or serp.result_selector.',
  'unexpected-page': 'Paused: Google showed an unexpected page twice in a row.',
  'extension-missing': 'Paused: the rank extension is not numbering results.',
  'hard-block': 'Paused: Google blocked a search.',
  'captcha-timeout': 'Paused: the captcha was not solved in time. Resume when you can solve it.',
  'browser-disconnected': 'Paused: the search browser closed. Resume to start it again.',
};

interface Worker {
  tab: SearchTab | null;
  generation: number;
  blockedDomain: string | null;
  rowId: string | null;
  domain: string | null;
  page: 1 | 2;
  step: string;
}

/** The domain most rows share, for a canary without one of its own. */
function commonDomain(rows: InputRow[]): string | null {
  const counts = new Map<string, number>();
  for (const row of rows) {
    if (row.key.domain) counts.set(row.key.domain, (counts.get(row.key.domain) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export class Engine implements RunEngine, AttentionBroker {
  readonly #deps: EngineDeps;
  readonly #clock: Clock;

  #runFolder = '';
  #runId: string | null = null;
  #rows: InputRow[] = [];
  #queue: InputRow[] = [];
  #results = new Map<string, RowResult>();
  #statusListeners = new Set<(s: EngineStatus) => void>();
  #rowListeners = new Set<(r: RowResult) => void>();

  // Session: from start() to stop or finish.
  #active = false;
  #endPhase: RunPhase = 'idle';
  #control: 'run' | 'paused' | 'stopping' = 'run';
  #message: string | null = null;
  #session: Promise<void> | null = null;
  #launching: Promise<void> | null = null;
  #stopInfo: { by: Actor; reason?: string } = { by: 'user' };
  #policyStop: { failure: FailureReason | null; rowId: string | null } = { failure: null, rowId: null };
  #resumeNotBefore: { reason: string; untilMs: number } | null = null;
  #stopSignal = new AbortController();
  #gateSignal = new AbortController();
  #waiters = new Set<() => void>();
  #workers = new Map<number, Worker>();
  #pagesInProgress = 0;
  #unsubscribe: (() => void)[] = [];

  // Browser. A new generation makes every earlier tab stale.
  #generation = 0;
  #tabGenerations = new WeakMap<SearchTab, number>();
  #browserDown = true;
  #relaunching = false;
  #seeded = '';
  #seeding: Promise<void> = Promise.resolve();
  #tabUrls = new WeakMap<SearchTab, string>();
  #tabRows = new WeakMap<SearchTab, string | null>();

  // Attention
  #attention: { reason: AttentionReason; sinceMs: number } | null = null;
  #attentionChain: Promise<unknown> = Promise.resolve();
  #timedOut = false;
  /** A hand-off in a visible window: the person closing it is not a lost browser. */
  #visibleHandoff = false;

  // Run bookkeeping
  #canaryDue = false;
  #canaryRun: Promise<void> | null = null;
  #rowsSinceCanary = 0;
  #unexpectedInARow = 0;
  #autoRetried = false;
  #lastPolicyState = '';
  #journalChain: Promise<unknown> = Promise.resolve();

  constructor(deps: EngineDeps) {
    this.#deps = deps;
    this.#clock = deps.clock ?? realClock;
  }

  // ---- RunEngine ----

  async open(runFolder: string, rows: InputRow[], resume: Map<string, RowResult>): Promise<void> {
    if (this.#active) throw new Error('a run is already active');
    this.#runFolder = runFolder;
    this.#runId = basename(runFolder);
    this.#rows = [...rows].sort((a, b) => a.key.row - b.key.row);
    this.#results = new Map();
    for (const row of this.#rows) {
      const id = rowKeyId(row.key);
      const previous = resume.get(id);
      if (previous) this.#results.set(id, previous);
    }
    this.#queue = this.#rows.filter((row) => !this.#results.has(rowKeyId(row.key)));
    this.#endPhase = 'idle';
    this.#message = null;
    this.#resumeNotBefore = null;
    // A storm or hard-block cooldown also holds after the application is restarted.
    for await (const event of this.#deps.journal.readAll()) {
      if (event.t === 'policy' && event.state.s === 'stopped') {
        this.#resumeNotBefore = { reason: event.state.reason, untilMs: event.state.resumeNotBeforeMs };
      }
    }
    this.#emit();
  }

  async start(): Promise<void> {
    if (this.#active) return this.#launching ?? undefined;
    if (this.#runId === null) throw new Error('no run is open');
    const allowed = this.#canResume();
    if (!allowed.ok) throw new Error(allowed.reason);

    this.#active = true;
    this.#control = 'run';
    this.#message = null;
    this.#stopInfo = { by: 'user' };
    this.#policyStop = { failure: null, rowId: null };
    this.#stopSignal = new AbortController();
    this.#gateSignal = new AbortController();
    this.#attentionChain = Promise.resolve();
    this.#attention = null;
    this.#timedOut = false;
    this.#unexpectedInARow = 0;
    this.#autoRetried = false;
    this.#rowsSinceCanary = 0;
    this.#canaryDue = this.#deps.config.get().canary.keyword.trim() !== '';
    this.#lastPolicyState = '';
    this.#emit();

    this.#launching = this.#beginSession();
    try {
      await this.#launching;
    } catch (error) {
      if (this.#active) await this.#endSession(false);
      throw error;
    } finally {
      this.#launching = null;
    }
  }

  async pause(): Promise<void> {
    if (!this.#active || this.#control !== 'run') return;
    await this.#pauseBy('user');
  }

  async resume(): Promise<{ ok: boolean; reason?: string }> {
    const allowed = this.#canResume();
    if (!allowed.ok) return allowed;
    if (this.#active && this.#control === 'stopping') await this.#session;
    if (!this.#active) {
      try {
        await this.start();
      } catch (error) {
        return { ok: false, reason: message(error) };
      }
      return { ok: true };
    }
    if (this.#control !== 'paused') return { ok: true };
    if (this.#browserDown) {
      try {
        await this.#relaunch();
      } catch (error) {
        return { ok: false, reason: message(error) };
      }
    }
    this.#control = 'run';
    this.#timedOut = false;
    this.#message = null;
    await this.#write({ t: 'run-state', state: 'running', by: 'user' });
    this.#wake();
    this.#emit();
    return { ok: true };
  }

  async stop(): Promise<void> {
    if (!this.#active) return;
    await this.#launching?.catch(() => {});
    this.#requestStop('user');
    await this.#session;
  }

  async retryFailed(): Promise<number> {
    const rows = this.#retryable(() => true);
    this.#enqueue(rows);
    if (rows.length > 0 && !this.#active && this.#endPhase === 'finished') this.#endPhase = 'stopped';
    this.#wake();
    this.#emit();
    return rows.length;
  }

  status(): EngineStatus {
    const counts = { FOUND: 0, NOT_IN_TOP_20: 0, FAILED: 0, SKIPPED: 0, pending: 0, 'in-progress': 0 };
    const queued = new Set(this.#queue.map((row) => rowKeyId(row.key)));
    const inProgress = new Set([...this.#workers.values()].map((w) => w.rowId));
    for (const row of this.#rows) {
      const id = rowKeyId(row.key);
      const result = this.#results.get(id);
      if (inProgress.has(id)) counts['in-progress']++;
      else if (queued.has(id) || !result) counts.pending++;
      else counts[result.status]++;
    }
    return {
      phase: this.#phase(),
      policy: this.#deps.policy.state(),
      runId: this.#runId,
      counts,
      current: [...this.#workers.values()]
        .filter((w) => w.rowId !== null)
        .map((w) => ({ rowId: w.rowId as string, page: w.page, step: w.step })),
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

  // ---- AttentionBroker ----

  request(tab: SearchTab, reason: AttentionReason, signal: AbortSignal): Promise<AttentionOutcome> {
    // One person, one window: further captchas wait their turn.
    const turn = this.#attentionChain.then(() => this.#attend(tab, reason, signal));
    this.#attentionChain = turn.catch(() => {});
    return turn;
  }

  async #attend(tab: SearchTab, reason: AttentionReason, signal: AbortSignal): Promise<AttentionOutcome> {
    // Nobody answered the last one: do not start another until the person resumes.
    while (this.#timedOut && !signal.aborted) await this.#changed();
    if (signal.aborted) return 'stopped';
    if (this.#isStale(tab)) return 'resolved';

    const { bridge, channel, browser } = this.#deps;
    const rowId = this.#tabRows.get(tab) ?? null;
    const since = this.#clock.now();
    const deadline = since + this.#config().captcha.solve_timeout_s * 1000;
    this.#attention = { reason, sinceMs: since };
    this.#closeGate();
    this.#message = reason === 'consent' ? 'Waiting for you (consent page)' : 'Waiting for you (captcha)';
    this.#emit();

    let openVisible = false;
    const off = channel.onMessage((m) => {
      if (m.type === 'open-visible') openVisible = true;
    });
    let watched = tab;
    let visible = false;
    let bridged = false;
    let hardBlocked = false;
    let outcome: AttentionOutcome = 'stopped';
    try {
      await this.#write({ t: 'attention', reason, rowId });
      try {
        await bridge.start(tab, channel);
        bridged = true;
      } catch (error) {
        this.#message = `The live view could not start: ${message(error)}`;
        this.#emit();
      }
      while (!signal.aborted) {
        if (openVisible && !visible) {
          if (bridged) await bridge.stop();
          bridged = false;
          // Pages in progress finish before their browser is closed.
          while (this.#pagesInProgress > 0 && !signal.aborted) await this.#changed();
          if (signal.aborted) break;
          visible = true;
          this.#visibleHandoff = true;
          this.#relaunching = true;
          this.#generation++;
          try {
            watched = await browser.relaunchHeaded(this.#tabUrls.get(tab) ?? '');
          } catch (error) {
            this.#message = `The visible window could not open: ${message(error)}`;
            break; // headless is relaunched below and the search is tried again
          }
          this.#relaunching = false;
        }
        // The person closing the visible window means carry on: the search is loaded again. A headless
        // browser that went away ends the hand-off, and the run is already paused.
        if (this.#browserDown) {
          if (visible) outcome = 'resolved';
          break;
        }
        const kind = await this.#kindOf(watched);
        if (kind === 'results' || kind === 'no-results') {
          outcome = 'resolved';
          break;
        }
        if (kind === 'hard-block') {
          hardBlocked = true;
          break;
        }
        if (this.#clock.now() >= deadline) {
          outcome = 'timeout';
          break;
        }
        await this.#clock.sleep(ATTENTION_POLL_MS, signal).catch(() => {});
      }
    } finally {
      off();
      this.#relaunching = false;
      this.#visibleHandoff = false;
      if (bridged) await bridge.stop().catch(() => {});
      channel.send({ type: 'ended', outcome });
      if (visible) {
        await this.#relaunch().catch(async (error) => {
          await this.#pauseBy('error', 'browser-disconnected', message(error));
        });
      }
    }

    const at = this.#clock.now();
    const waitedMs = at - since;
    await this.#write({ t: 'attention-ended', outcome, waitedMs });
    // The decision is applied before the other tabs are released.
    if (hardBlocked) {
      const decision = await this.#report({ t: 'page-loaded', kind: 'hard-block', at }, rowId);
      this.#policyStop = { failure: 'hard-block', rowId };
      if (decision.action !== 'stop-run') await this.#pauseBy('policy', 'hard-block');
    } else if (outcome === 'resolved' && reason === 'captcha') {
      await this.#report({ t: 'captcha-solved', at, waitedMs }, rowId);
    } else if (outcome === 'timeout') {
      this.#timedOut = true;
      if (reason === 'captcha') await this.#report({ t: 'captcha-timeout', at }, rowId);
      await this.#pauseBy('policy', 'captcha-timeout');
    }
    this.#attention = null;
    if (this.#control === 'run') this.#message = null;
    this.#wake();
    this.#emit();
    return outcome;
  }

  async #kindOf(tab: SearchTab): Promise<string | null> {
    const cfg = this.#config();
    try {
      const analysis = await tab.analyse({
        resultSelector: cfg.serp.result_selector,
        startParam: cfg.serp.start_param,
        nextLinkSelector: cfg.serp.next_link_selector,
      });
      return analysis.kind;
    } catch {
      return null; // the page is navigating
    }
  }

  // ---- Session ----

  async #beginSession(): Promise<void> {
    const { browser, config, policy } = this.#deps;
    const cfg = config.get();
    policy.reconfigure(cfg);
    policy.startSession();
    let launched: LaunchResult;
    try {
      launched = await this.#launch(cfg);
    } catch (error) {
      this.#active = false;
      this.#endPhase = 'stopped';
      this.#message = `The search browser could not start: ${message(error)}`;
      await browser.close().catch(() => {});
      this.#emit();
      throw error;
    }
    this.#unsubscribe = [
      browser.onDisconnected(() => this.#onDisconnected()),
      config.onChange((next, keys) => {
        policy.reconfigure(next);
        void this.#write({ t: 'config-changed', keys, config: next }).catch(() => {});
        this.#wake();
      }),
    ];
    await this.#write({
      t: 'session-started',
      sessionId: `s-${new Date(this.#clock.now()).toISOString()}`,
      config: cfg,
      chromeVersion: launched.chromeVersion,
      extension: launched.extension,
    });
    await this.#write({ t: 'run-state', state: 'running', by: 'user' });
    if (cfg.extension.required && !launched.extension.loaded) {
      this.#browserDown = true; // resuming relaunches, to load the extension again
      await this.#pauseBy('error', 'extension-missing', launched.extension.error);
    }
    this.#session = this.#supervise().catch((error) => {
      this.#requestStop('error', message(error));
      return this.#endSession(false);
    });
    this.#emit();
  }

  /** Keeps the workers going until the queue is done or the run stops. */
  async #supervise(): Promise<void> {
    const running = new Map<number, Promise<void>>();
    for (;;) {
      const changed = this.#changed();
      if (this.#control !== 'stopping' && this.#queue.length > 0) {
        for (let index = 0; index < this.#config().concurrency.tabs; index++) {
          if (running.has(index)) continue;
          const worker = this.#workers.get(index) ?? {
            tab: null,
            generation: -1,
            blockedDomain: null,
            rowId: null,
            domain: null,
            page: 1,
            step: '',
          };
          this.#workers.set(index, worker);
          running.set(
            index,
            this.#work(index, worker).finally(() => {
              running.delete(index);
              this.#wake();
            }),
          );
        }
      }
      if (running.size === 0) {
        if (this.#control === 'stopping') break;
        if (this.#control === 'run' && this.#queue.length === 0) {
          if (!this.#autoRetry()) break;
          continue;
        }
      }
      await changed;
    }
    await this.#endSession(this.#control !== 'stopping');
  }

  async #endSession(finished: boolean): Promise<void> {
    for (const off of this.#unsubscribe.splice(0)) off();
    this.#relaunching = true;
    for (const worker of this.#workers.values()) await worker.tab?.close().catch(() => {});
    this.#workers.clear();
    await this.#deps.browser.close().catch(() => {});
    this.#relaunching = false;
    this.#browserDown = true;
    const { by, reason } = this.#stopInfo;
    const state = finished ? 'finished' : 'stopped';
    await this.#write({ t: 'run-state', state, by: finished ? 'user' : by, ...(!finished && reason && { reason }) })
      .then(() => this.#write({ t: 'session-ended' }))
      .catch(() => {});
    this.#active = false;
    this.#endPhase = state;
    if (finished) this.#message = 'Finished';
    this.#emit();
  }

  #requestStop(by: Actor, reason?: string, until?: number): void {
    if (!this.#active || this.#control === 'stopping') return;
    this.#control = 'stopping';
    this.#stopInfo = { by, reason };
    this.#message = (reason && STOP_MESSAGES[reason]) || (reason ? `Stopped: ${reason}` : 'Stopped');
    if (until !== undefined) this.#message += `. Resume after ${localTime(until)}.`;
    this.#stopSignal.abort();
    this.#closeGate();
    this.#wake();
    this.#emit();
  }

  async #pauseBy(by: Actor, reason?: string, detail?: string): Promise<void> {
    if (this.#control !== 'run') return;
    this.#control = 'paused';
    this.#message = (reason && PAUSE_MESSAGES[reason]) || (reason ? `Paused: ${reason}` : 'Paused by you');
    if (detail) this.#message += ` (${detail})`;
    this.#closeGate();
    this.#wake();
    this.#emit();
    await this.#write({ t: 'run-state', state: 'paused', by, ...(reason && { reason }) });
  }

  #canResume(): { ok: true } | { ok: false; reason: string } {
    const now = this.#clock.now();
    const own = this.#deps.policy.canResume(now);
    const held = this.#resumeNotBefore;
    const blocked = !own.ok ? own : held && now < held.untilMs ? held : null;
    if (!blocked) return { ok: true };
    const why = STOP_MESSAGES[blocked.reason] ?? blocked.reason;
    return { ok: false, reason: `${why}. Resume after ${localTime(blocked.untilMs)}.` };
  }

  #phase(): RunPhase {
    if (!this.#active) return this.#endPhase;
    if (this.#control === 'stopping') return 'stopping';
    if (this.#attention) return 'attention';
    if (this.#control === 'paused') return this.#pagesInProgress > 0 ? 'pausing' : 'paused';
    return 'running';
  }

  // ---- Workers ----

  async #untilOpen(): Promise<void> {
    for (;;) {
      if (this.#control === 'stopping') throw new Interrupted();
      if (this.#control === 'run' && !this.#attention) return;
      await this.#changed();
    }
  }

  async #work(index: number, worker: Worker): Promise<void> {
    try {
      while (index < this.#config().concurrency.tabs) {
        await this.#untilOpen();
        const next = this.#queue[0];
        if (!next) break;
        const skip = skipReason(next, this.#config());
        if (!skip) {
          if (this.#canaryRun) {
            await this.#canaryRun;
            continue;
          }
          if (this.#canaryDue) {
            this.#canaryRun = this.#canary(worker).finally(() => (this.#canaryRun = null));
            await this.#canaryRun;
            continue;
          }
        }
        this.#queue.shift();
        if (skip) await this.#skip(next, skip);
        else await this.#processRow(worker, next);
      }
    } catch (error) {
      if (!(error instanceof Interrupted)) this.#requestStop('error', message(error));
    }
    await worker.tab?.close().catch(() => {});
    worker.tab = null;
    this.#workers.delete(index);
  }

  async #skip(row: InputRow, skip: NonNullable<RowResult['skip']>): Promise<void> {
    await this.#finishRow(row, {
      key: row.key,
      status: 'SKIPPED',
      rank: null,
      rankSource: null,
      match: null,
      pages: [],
      checkedAt: null,
      attempt: this.#attemptFor(row),
      skip,
      notes: [],
    });
  }

  #attemptFor(row: InputRow): number {
    return (this.#results.get(rowKeyId(row.key))?.attempt ?? 0) + 1;
  }

  async #processRow(worker: Worker, row: InputRow): Promise<void> {
    const id = rowKeyId(row.key);
    const attempt = this.#attemptFor(row);
    worker.rowId = id;
    worker.domain = row.key.domain;
    worker.page = 1;
    worker.step = 'starting';
    let outcome: RowOutcome;
    try {
      await this.#write({ t: 'row-started', rowId: id, attempt });
      this.#emit();
      const generation = this.#generation;
      try {
        outcome = await searchRow(this.#host(worker), row, { canary: false, maxPages: 2 });
      } catch (error) {
        if (error instanceof Interrupted) throw error;
        // Give a browser disconnect the chance to be seen before blaming the row.
        await delay(0);
        if (this.#browserDown || generation !== this.#generation) throw new Interrupted();
        outcome = {
          status: 'FAILED',
          failure: 'internal-error',
          rank: null,
          rankSource: null,
          match: null,
          pages: [],
          checkedAt: null,
          notes: [message(error)],
        };
      }
    } catch (error) {
      worker.rowId = null;
      if (!(error instanceof Interrupted)) throw error;
      this.#enqueue([row]);
      if (this.#control === 'stopping') throw error;
      return;
    }

    const { pause, failure, ...rest } = outcome;
    if (failure === 'unexpected-page') this.#unexpectedInARow++;
    else this.#unexpectedInARow = 0;
    if (pause) await this.#pauseBy(pause === 'hard-block' ? 'policy' : 'error', pause);
    else if (this.#unexpectedInARow >= 2) {
      this.#unexpectedInARow = 0;
      await this.#pauseBy('error', 'unexpected-page');
    }

    const canary = this.#config().canary;
    if (canary.keyword.trim() !== '' && ++this.#rowsSinceCanary >= canary.every_rows) this.#canaryDue = true;
    await this.#finishRow(row, { key: row.key, ...rest, attempt, ...(failure && { failure }) });
    worker.rowId = null;
    this.#emit();
  }

  async #finishRow(row: InputRow, result: RowResult): Promise<void> {
    const id = rowKeyId(row.key);
    await this.#write({ t: 'row-finished', result });
    this.#results.set(id, result);
    // A later attempt at this row starts clean.
    if (this.#policyStop.rowId === id) this.#policyStop = { failure: null, rowId: null };
    for (const worker of this.#workers.values()) if (worker.rowId === id) worker.rowId = null;
    for (const listener of this.#rowListeners) listener(result);
    await this.#report({ t: 'row-finished', status: result.status, at: this.#clock.now() }, id);
    this.#emit();
  }

  /** The canary goes through the row procedure but is not a sheet row. */
  async #canary(worker: Worker): Promise<void> {
    const cfg = this.#config();
    // The sheet's domains are in `domainOf` form, so the configured one is put in it too (it may be a whole URL).
    const configured = cfg.canary.domain.trim();
    const domain = (domainOf(configured) ?? configured.toLowerCase()) || commonDomain(this.#rows);
    if (!domain || cfg.canary.keyword.trim() === '') {
      this.#canaryDue = false;
      return;
    }
    const row: InputRow = {
      key: { sheet: '', row: 0, keyword: cfg.canary.keyword.trim(), domain },
      url: domain,
      existingRanking: null,
    };
    worker.domain = domain;
    // A rank within max_rank <= 10 can only be on page 1, so the usual canary is a single load.
    const maxPages = cfg.canary.max_rank > 10 ? 2 : 1;
    let outcome: RowOutcome;
    try {
      outcome = await searchRow(this.#host(worker), row, { canary: true, maxPages });
    } catch (error) {
      if (!(error instanceof Interrupted)) this.#canaryDue = false;
      else if (this.#control === 'stopping' || this.#browserDown) throw error;
      return;
    }
    if (outcome.pause) await this.#pauseBy(outcome.pause === 'hard-block' ? 'policy' : 'error', outcome.pause);
    // After a layout or extension problem it has not been checked yet: try again on resume.
    if (outcome.pause === 'layout-changed' || outcome.pause === 'extension-missing') return;
    this.#canaryDue = false;
    this.#rowsSinceCanary = 0;
    if (outcome.status === 'FAILED') return; // a technical failure says nothing about filtering
    const ok = outcome.rank !== null && outcome.rank <= cfg.canary.max_rank;
    await this.#write({ t: 'canary', ok, rank: outcome.rank });
    await this.#report({ t: 'canary', ok, at: this.#clock.now() }, null);
  }

  #retryable(include: (r: RowResult) => boolean): InputRow[] {
    const max = this.#config().retry.max_attempts;
    const queued = new Set(this.#queue.map((row) => rowKeyId(row.key)));
    return this.#rows.filter((row) => {
      const id = rowKeyId(row.key);
      const result = this.#results.get(id);
      return !queued.has(id) && result?.status === 'FAILED' && result.attempt < max && include(result);
    });
  }

  #autoRetry(): boolean {
    if (this.#autoRetried || !this.#config().retry.auto_retry_at_end) return false;
    this.#autoRetried = true;
    const rows = this.#retryable((r) => r.failure !== 'storm-stop' && r.failure !== 'hard-block');
    this.#enqueue(rows);
    return rows.length > 0;
  }

  #enqueue(rows: InputRow[]): void {
    this.#queue = [...this.#queue, ...rows].sort((a, b) => a.key.row - b.key.row);
  }

  // ---- What the row procedure needs ----

  #host(worker: Worker): RowHost {
    return {
      runFolder: this.#runFolder,
      matchTarget: this.#deps.matchTarget,
      config: () => this.#config(),
      now: () => this.#clock.now(),
      acquireSlot: (kind) => this.#acquireSlot(kind),
      prepareTab: (domain) => this.#prepareTab(worker, domain),
      busy: (delta) => {
        this.#pagesInProgress += delta;
        if (this.#pagesInProgress === 0) {
          this.#wake();
          this.#emit();
        }
      },
      step: (page, step) => {
        worker.page = page;
        worker.step = step;
        this.#emit();
      },
      landed: (tab, url) => {
        this.#tabUrls.set(tab, url);
      },
      releaseSlot: () => {
        this.#deps.policy.report({ t: 'page-loaded', kind: 'unexpected', at: this.#clock.now() });
      },
      pageLoaded: async (event) => {
        await this.#write({ t: 'page-loaded', ...event });
        const at = this.#clock.now();
        return this.#report({ t: 'page-loaded', kind: event.kind, at }, event.rowId);
      },
      attention: (tab, reason) => {
        this.#tabRows.set(tab, worker.rowId);
        return this.request(tab, reason, this.#stopSignal.signal);
      },
      isStale: (tab) => this.#isStale(tab),
      highlightIsForThisRow: (domain) => this.#seeded === domain,
      stopFailure: (rowId) => (rowId !== null && this.#policyStop.rowId === rowId ? this.#policyStop.failure : null),
    };
  }

  async #acquireSlot(kind: SlotKind): Promise<void> {
    const { policy } = this.#deps;
    for (;;) {
      await this.#untilOpen();
      const gate = this.#gateSignal.signal;
      const granted = policy.acquireSlot(kind, gate);
      // The policy changes state while we wait without telling anyone, so look now and then. A slot granted
      // at once cancels the first look.
      const first = setImmediate(() => this.#samplePolicy());
      const sampler = setInterval(() => this.#samplePolicy(), POLICY_SAMPLE_MS);
      try {
        await granted;
        this.#recordPolicy(policy.state());
        return;
      } catch (error) {
        this.#samplePolicy(); // a policy may refuse because it has just stopped the run
        if (!gate.aborted) throw error;
      } finally {
        clearImmediate(first);
        clearInterval(sampler);
      }
    }
  }

  #samplePolicy(): void {
    const state = this.#deps.policy.state();
    this.#recordPolicy(state);
    if (state.s === 'session-cap') this.#requestStop('policy', 'session-cap');
    else if (state.s === 'stopped' && state.resumeNotBeforeMs > this.#clock.now()) {
      this.#stopRun(state.reason, state.resumeNotBeforeMs, null);
    }
  }

  #recordPolicy(state: PolicyState): void {
    const key = JSON.stringify(state);
    if (key === this.#lastPolicyState || (this.#lastPolicyState === '' && state.s === 'ready')) return;
    this.#lastPolicyState = key;
    void this.#write({ t: 'policy', state }).catch(() => {});
    this.#emit();
  }

  #stopRun(reason: StopRunReason, resumeNotBeforeMs: number, rowId: string | null): void {
    this.#resumeNotBefore = { reason, untilMs: resumeNotBeforeMs };
    this.#recordPolicy({ s: 'stopped', reason, resumeNotBeforeMs });
    if (this.#control === 'stopping') return;
    const failure = reason === 'storm' ? 'storm-stop' : reason === 'hard-block' ? 'hard-block' : null;
    this.#policyStop = { failure, rowId };
    this.#requestStop('policy', reason, resumeNotBeforeMs);
  }

  async #report(input: PolicyInput, rowId: string | null): Promise<PolicyDecision> {
    const decision = this.#deps.policy.report(input);
    if (decision.action === 'stop-run') {
      this.#stopRun(decision.reason, decision.resumeNotBeforeMs, rowId);
    } else {
      if (this.#control !== 'stopping') this.#recordPolicy(this.#deps.policy.state());
      if (decision.action === 'pause-all') await this.#pauseBy('policy', decision.reason);
    }
    return decision;
  }

  async #prepareTab(worker: Worker, domain: string): Promise<SearchTab> {
    const { browser } = this.#deps;
    if (this.#browserDown) throw new Interrupted();
    if (!worker.tab || worker.generation !== this.#generation) {
      const generation = this.#generation;
      worker.tab = await browser.openTab();
      worker.generation = generation;
      worker.blockedDomain = null;
      this.#tabGenerations.set(worker.tab, generation);
    }
    const tab = worker.tab;
    await this.#seedSiteList(domain);
    if (worker.blockedDomain !== domain) {
      await tab.setBlockedDomains([domain]);
      worker.blockedDomain = domain;
    }
    return tab;
  }

  /** The list is shared by all tabs, so it holds every domain being searched right now. */
  #seedSiteList(domain: string): Promise<void> {
    const seed = this.#seeding.then(async () => {
      if (!this.#config().extension.seed_site_list) return;
      const domains = new Set([domain]);
      for (const worker of this.#workers.values()) if (worker.rowId && worker.domain) domains.add(worker.domain);
      const sorted = [...domains].sort();
      if (sorted.join(' ') === this.#seeded) return;
      await this.#deps.browser.setSiteList(sorted);
      this.#seeded = sorted.join(' ');
    });
    this.#seeding = seed.catch(() => {});
    return seed;
  }

  // ---- Browser ----

  async #launch(cfg: Config): Promise<LaunchResult> {
    this.#generation++;
    this.#seeded = '';
    const launched = await this.#deps.browser.launch(cfg);
    this.#browserDown = false;
    return launched;
  }

  async #relaunch(): Promise<void> {
    this.#relaunching = true;
    try {
      await this.#deps.browser.close().catch(() => {});
      this.#browserDown = true;
      const cfg = this.#config();
      const launched = await this.#launch(cfg);
      if (cfg.extension.required && !launched.extension.loaded) {
        this.#browserDown = true;
        throw new Error(launched.extension.error ?? 'the rank extension did not load');
      }
    } finally {
      this.#relaunching = false;
    }
  }

  #onDisconnected(): void {
    if (this.#relaunching) return;
    this.#browserDown = true;
    this.#generation++;
    if (!this.#visibleHandoff) void this.#pauseBy('error', 'browser-disconnected').catch(() => {});
  }

  #isStale(tab: SearchTab): boolean {
    const generation = this.#tabGenerations.get(tab);
    return this.#browserDown || (generation !== undefined && generation !== this.#generation);
  }

  // ---- Plumbing ----

  #config(): Config {
    return this.#deps.config.get();
  }

  /** Stops grants that are being waited for; they are asked for again once the gate opens. */
  #closeGate(): void {
    this.#gateSignal.abort();
    this.#gateSignal = new AbortController();
  }

  #changed(): Promise<void> {
    return new Promise((resolve) => this.#waiters.add(resolve));
  }

  #wake(): void {
    const waiters = [...this.#waiters];
    this.#waiters.clear();
    for (const resolve of waiters) resolve();
  }

  #emit(): void {
    if (this.#statusListeners.size === 0) return;
    const status = this.status();
    for (const listener of this.#statusListeners) listener(status);
  }

  /** Appends in call order. A journal that cannot be written ends the run: nothing would be recorded. */
  #write(body: JournalBody): Promise<void> {
    const event = { at: new Date(this.#clock.now()).toISOString(), ...body } as JournalEvent;
    const appended = this.#journalChain.then(() => this.#deps.journal.append(event));
    this.#journalChain = appended.catch(() => {});
    return appended.catch((error) => {
      this.#requestStop('error', `the journal cannot be written: ${message(error)}`);
      throw new Interrupted();
    });
  }
}

export function createEngine(deps: EngineDeps): Engine {
  return new Engine(deps);
}
