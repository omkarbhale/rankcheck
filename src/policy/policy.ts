// All pacing, break, backoff and stop rules (docs/design.md, "Anti-flagging behaviour"). Pure: time and
// randomness come from the injected Clock and Rng, and there is no I/O.
//
// Every wait is derived from a timestamp and a stored random draw, never from a running timer. So a request
// that is withdrawn and made again (pause and resume) neither restarts nor redraws its wait, and a live
// setting change applies to the wait in progress.
import { setTimeout as delay } from 'node:timers/promises';
import type {
  Clock,
  Config,
  Policy,
  PolicyDecision,
  PolicyInput,
  PolicyState,
  Rng,
  SlotKind,
} from '../contracts/index.ts';
import { insideHours, nextOpening, parseActiveHours, type ActiveHours } from './hours.ts';

/** The sections of the configuration the policy reads. */
export type PolicyConfig = Pick<Config, 'pacing' | 'concurrency' | 'captcha' | 'canary'>;

export interface PolicyOptions {
  config: PolicyConfig;
  clock?: Clock;
  rng?: Rng;
}

type StopReason = 'storm' | 'hard-block' | 'canary';

const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms, signal) => delay(ms, undefined, { signal }),
};

/** Longest single sleep, so a PC that was suspended notices the real time soon after it wakes. */
const MAX_SLEEP_MS = 60_000;
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

const uniformMs = (minS: number, maxS: number, draw: number): number =>
  Math.round((minS + draw * Math.max(0, maxS - minS)) * 1000);

interface Waiter {
  kind: SlotKind;
  signal: AbortSignal;
  grant(): void;
  fail(error: Error): void;
}

class PacingPolicy implements Policy {
  readonly #clock: Clock;
  readonly #rng: Rng;
  #cfg: PolicyConfig;
  #hours: ActiveHours | null;

  // Slots
  #queue: Waiter[] = [];
  #inFlight = 0;
  #timer: AbortController | null = null;

  // Pacing. These outlive a session: stopping and starting again skips no wait.
  /** The latest start or end of a page load. */
  #lastLoadMs: number | null = null;
  #gapDraw: number;
  #breakAfterDraw: number;
  #breakLengthDraw: number;
  #loadsSinceBreak = 0;
  #cooldown: { at: number; draw: number } | null = null;
  #loadsSinceSolve = Infinity;

  // This session only
  #sessionLoads = 0;
  #capHit = false;

  // Stop rules. The history outlives a session too.
  #loads = 0;
  #captchas: { load: number; at: number }[] = [];
  #canaryMisses = 0;
  #stop: { reason: StopReason; resumeNotBeforeMs: number } | null = null;

  constructor({ config, clock = realClock, rng = { next: Math.random } }: PolicyOptions) {
    this.#clock = clock;
    this.#rng = rng;
    this.#cfg = config;
    this.#hours = parseActiveHours(config.pacing.active_hours);
    this.#gapDraw = rng.next();
    this.#breakAfterDraw = rng.next();
    this.#breakLengthDraw = rng.next();
  }

  acquireSlot(kind: SlotKind, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason);
      const abort = (): void => {
        this.#queue = this.#queue.filter((w) => w !== waiter);
        reject(signal.reason);
        this.#pump();
      };
      const waiter: Waiter = {
        kind,
        signal,
        grant: () => {
          signal.removeEventListener('abort', abort);
          resolve();
        },
        fail: (error) => {
          signal.removeEventListener('abort', abort);
          reject(error);
        },
      };
      signal.addEventListener('abort', abort, { once: true });
      this.#queue.push(waiter);
      this.#pump();
    });
  }

  report(input: PolicyInput): PolicyDecision {
    let decision: PolicyDecision = { action: 'continue' };
    const { captcha, canary } = this.#cfg;
    switch (input.t) {
      case 'page-loaded':
        // Clamped: a hard block seen during a hand-off is reported without a slot of its own.
        this.#inFlight = Math.max(0, this.#inFlight - 1);
        this.#lastLoadMs = Math.max(this.#lastLoadMs ?? input.at, input.at);
        this.#loads++;
        if (input.kind === 'hard-block') {
          decision = this.#stopRun('hard-block', input.at + captcha.hard_block_cooldown_min * MINUTE_MS);
        } else if (input.kind === 'captcha') {
          this.#captchas.push({ load: this.#loads, at: input.at });
          if (this.#isStorm(input.at)) {
            decision = this.#stopRun('storm', input.at + captcha.storm_cooldown_min * MINUTE_MS);
          }
        }
        break;
      case 'captcha-solved':
        this.#cooldown = { at: input.at, draw: this.#rng.next() };
        this.#loadsSinceSolve = 0;
        break;
      case 'captcha-timeout':
        decision = { action: 'pause-all', reason: 'captcha-timeout' };
        break;
      case 'canary':
        if (input.ok) this.#canaryMisses = 0;
        else if (++this.#canaryMisses >= canary.misses_to_stop) decision = this.#stopRun('canary', input.at);
        break;
      case 'row-finished':
        break;
    }
    this.#pump();
    return decision;
  }

  state(): PolicyState {
    if (this.#stop) return { s: 'stopped', ...this.#stop };
    if (this.#capHit) return { s: 'session-cap' };
    const now = this.#clock.now();
    const next = this.#queue[0];
    if (next) return this.#waitFor(next.kind, now);
    const cooledMs = this.#cooldownEndMs();
    return cooledMs > now ? { s: 'cooldown', untilMs: cooledMs, reason: 'captcha' } : { s: 'ready' };
  }

  canResume(nowMs: number): { ok: true } | { ok: false; untilMs: number; reason: string } {
    const stop = this.#stop;
    if (!stop || nowMs >= stop.resumeNotBeforeMs) return { ok: true };
    return { ok: false, untilMs: stop.resumeNotBeforeMs, reason: stop.reason };
  }

  reconfigure(cfg: PolicyConfig): void {
    this.#hours = parseActiveHours(cfg.pacing.active_hours);
    this.#cfg = cfg;
    if (!this.#capReached()) this.#capHit = false;
    this.#pump();
  }

  startSession(): void {
    this.#sessionLoads = 0;
    this.#capHit = false;
    this.#inFlight = 0;
    if (this.#stop && this.canResume(this.#clock.now()).ok) this.#stop = null;
    this.#pump();
  }

  /** Grants every slot that is due, first come first served, and sleeps until the next one is. */
  #pump(): void {
    this.#timer?.abort();
    this.#timer = null;
    for (let next = this.#queue[0]; next; next = this.#queue[0]) {
      if (this.#stop) {
        for (const waiter of this.#queue.splice(0)) waiter.fail(new Error(`the run is stopped: ${this.#stop.reason}`));
        return;
      }
      // Tabs share one signal: while its listeners are still running, a later waiter is already withdrawn.
      if (next.signal.aborted) {
        this.#queue.shift();
        next.fail(next.signal.reason);
        continue;
      }
      if (this.#capReached()) {
        this.#capHit = true; // waits for a new session or a higher cap
        return;
      }
      if (this.#inFlight >= this.#cfg.concurrency.tabs) return; // the next report frees a slot
      const now = this.#clock.now();
      const wait = this.#waitFor(next.kind, now);
      if ('untilMs' in wait) {
        this.#wakeAt(wait.untilMs, now);
        return;
      }
      this.#queue.shift();
      this.#started(now);
      next.grant();
    }
  }

  #wakeAt(untilMs: number, now: number): void {
    const timer = new AbortController();
    this.#timer = timer;
    this.#clock.sleep(Math.min(MAX_SLEEP_MS, Math.max(1, untilMs - now)), timer.signal).then(
      () => {
        if (this.#timer === timer) this.#pump();
      },
      () => {}, // aborted: something changed and #pump has run again
    );
  }

  /** What a load of this kind is waiting for right now; `ready` when nothing. */
  #waitFor(kind: SlotKind, now: number): PolicyState {
    const { pacing, captcha } = this.#cfg;
    const factor = this.#loadsSinceSolve < captcha.backoff_searches ? captcha.backoff_factor : 1;
    const gapMs =
      kind === 'page2'
        ? uniformMs(pacing.page2_min_gap_s, pacing.page2_max_gap_s, this.#gapDraw)
        : uniformMs(pacing.min_gap_s, pacing.max_gap_s, this.#gapDraw);
    const gapEndMs = this.#lastLoadMs === null ? 0 : this.#lastLoadMs + Math.round(gapMs * factor);
    const breakEndMs = this.#breakDue()
      ? gapEndMs + uniformMs(pacing.break_min_s, pacing.break_max_s, this.#breakLengthDraw)
      : 0;
    const cooledMs = this.#cooldownEndMs();

    if (!insideHours(this.#hours, now)) {
      const earliest = Math.max(now, gapEndMs, breakEndMs, cooledMs);
      return { s: 'outside-hours', untilMs: nextOpening(this.#hours, earliest) };
    }
    if (cooledMs > now) return { s: 'cooldown', untilMs: cooledMs, reason: 'captcha' };
    if (breakEndMs > now) return { s: 'break', untilMs: breakEndMs };
    if (gapEndMs > now) return { s: 'waiting-gap', untilMs: gapEndMs };
    return { s: 'ready' };
  }

  #started(now: number): void {
    if (this.#breakDue()) {
      this.#loadsSinceBreak = 0;
      this.#breakAfterDraw = this.#rng.next();
      this.#breakLengthDraw = this.#rng.next();
    }
    this.#inFlight++;
    this.#sessionLoads++;
    this.#loadsSinceBreak++;
    this.#loadsSinceSolve++;
    this.#lastLoadMs = now;
    this.#gapDraw = this.#rng.next();
  }

  #breakDue(): boolean {
    const { break_every_min: min, break_every_max: max } = this.#cfg.pacing;
    const after = min + Math.floor(this.#breakAfterDraw * (Math.max(0, max - min) + 1));
    return this.#lastLoadMs !== null && this.#loadsSinceBreak >= after;
  }

  #cooldownEndMs(): number {
    if (!this.#cooldown) return 0;
    const { cooldown_min_s, cooldown_max_s } = this.#cfg.captcha;
    return this.#cooldown.at + uniformMs(cooldown_min_s, cooldown_max_s, this.#cooldown.draw);
  }

  #capReached(): boolean {
    const cap = this.#cfg.pacing.max_searches_per_session;
    return cap > 0 && this.#sessionLoads >= cap;
  }

  /** Called with the newest captcha already recorded. */
  #isStorm(at: number): boolean {
    const { storm_count, storm_within_searches, storm_per_hour } = this.#cfg.captcha;
    const withinLoads = this.#captchas.filter((c) => this.#loads - c.load < storm_within_searches).length;
    const withinHour = this.#captchas.filter((c) => at - c.at <= HOUR_MS).length;
    return withinLoads >= storm_count || withinHour >= storm_per_hour;
  }

  /** A later stop replaces an earlier one only when it holds the run for longer. */
  #stopRun(reason: StopReason, resumeNotBeforeMs: number): PolicyDecision {
    if (!this.#stop || resumeNotBeforeMs > this.#stop.resumeNotBeforeMs) this.#stop = { reason, resumeNotBeforeMs };
    return { action: 'stop-run', ...this.#stop };
  }
}

export function createPolicy(options: PolicyOptions): Policy {
  return new PacingPolicy(options);
}
