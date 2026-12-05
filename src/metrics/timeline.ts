// One pass over the journal that turns events into what the metrics are computed from: sessions, page loads,
// finished rows, and the spans of time in which the run was paused, waiting, resting or asking for the person.
import type {
  AttentionOutcome,
  AttentionReason,
  Config,
  JournalEvent,
  RowResult,
  SerpKind,
  SlotKind,
} from '../contracts/index.ts';
import { subtract, union, type Span } from './intervals.ts';

export interface Session extends Span {
  /** The settings it started with. */
  config: Config | null;
}

/** Everything that happened carries the time and the index of its session (-1 outside any). */
interface Stamped {
  at: number;
  session: number;
}

export interface Load extends Stamped {
  /** Estimated: the journal has the time the page had been read, and how long navigation took. */
  start: number;
  loadMs: number;
  kind: SerpKind;
  slot: SlotKind;
  rowId: string | null;
  numberedCount: number;
}

export interface Finished extends Stamped {
  result: RowResult;
}

export interface Attention extends Stamped {
  /** When it was asked for; `at` is when it ended, or the end of what is known while it still waits. */
  start: number;
  reason: AttentionReason;
  outcome: AttentionOutcome | null;
  waitedMs: number;
  startedBackoff: boolean;
}

export interface Timeline {
  sessions: Session[];
  loads: Load[];
  finished: Finished[];
  attentions: Attention[];
  canaries: (Stamped & { ok: boolean })[];
  stops: (Stamped & { reason: 'storm' | 'hard-block' | 'canary' })[];
  /** One span per break and per cooldown taken. */
  breaks: Span[];
  cooldowns: Span[];
  paused: Span[];
  outsideHours: Span[];
  /** Session time in which the run was meant to be working: not paused and not outside the allowed hours. */
  active: Span[];
  /** The latest settings in the journal. */
  config: Config | null;
}

/** Events after `nowMs` are ignored. A last session without an end is taken to be still running at `nowMs`. */
export function readTimeline(events: Iterable<JournalEvent>, nowMs: number): Timeline {
  const timeline: Timeline = {
    sessions: [],
    loads: [],
    finished: [],
    attentions: [],
    canaries: [],
    stops: [],
    breaks: [],
    cooldowns: [],
    paused: [],
    outsideHours: [],
    active: [],
    config: null,
  };

  let open: { start: number; lastAt: number; endedAt: number | null; config: Config | null } | null = null;
  let pausedSince: number | null = null;
  let outside: Span | null = null;
  let asking: { start: number; reason: AttentionReason } | null = null;
  const rest: { break: Span | null; cooldown: Span | null } = { break: null, cooldown: null };
  const stopsSeen = new Set<string>();

  const index = (): number => (open ? timeline.sessions.length : -1);

  const endOutsideHours = (at: number): void => {
    if (outside) timeline.outsideHours.push({ start: outside.start, end: Math.min(outside.end, at) });
    outside = null;
  };

  const endAttention = (at: number, outcome: AttentionOutcome | null, waitedMs: number): void => {
    if (!asking) return;
    const captchaSolved = asking.reason === 'captcha' && outcome === 'resolved';
    const rules = timeline.config?.captcha;
    timeline.attentions.push({
      at,
      session: index(),
      start: at - waitedMs,
      reason: asking.reason,
      outcome,
      waitedMs,
      startedBackoff: captchaSolved && !!rules && rules.backoff_factor > 1 && rules.backoff_searches > 0,
    });
    asking = null;
  };

  const endSession = (at: number): void => {
    if (!open) return;
    const end = open.endedAt ?? at;
    if (asking) endAttention(end, null, end - asking.start);
    if (pausedSince !== null) timeline.paused.push({ start: pausedSince, end });
    pausedSince = null;
    endOutsideHours(end);
    timeline.sessions.push({ start: open.start, end, config: open.config });
    open = null;
  };

  for (const event of events) {
    const at = Date.parse(event.at);
    if (at > nowMs) continue;
    // A crashed session has no end of its own: it lasted until its last event.
    if (event.t === 'session-started' && open) endSession(open.lastAt);
    if (open) open.lastAt = at;

    switch (event.t) {
      case 'session-started':
        open = { start: at, lastAt: at, endedAt: null, config: event.config };
        timeline.config = event.config;
        break;
      case 'session-ended':
        endSession(at);
        break;
      case 'config-changed':
        timeline.config = event.config;
        break;
      case 'run-state':
        if (event.state === 'paused') pausedSince ??= at;
        else {
          if (pausedSince !== null) timeline.paused.push({ start: pausedSince, end: at });
          pausedSince = null;
          if (open) open.endedAt = event.state === 'running' ? null : at;
        }
        break;
      case 'page-loaded':
        endOutsideHours(at);
        timeline.loads.push({
          at,
          session: index(),
          start: at - event.loadMs,
          loadMs: event.loadMs,
          kind: event.kind,
          slot: event.slot,
          rowId: event.rowId,
          numberedCount: event.numberedCount,
        });
        break;
      case 'row-finished':
        timeline.finished.push({ at, session: index(), result: event.result });
        break;
      case 'attention':
        asking = { start: at, reason: event.reason };
        break;
      case 'attention-ended':
        endAttention(at, event.outcome, event.waitedMs);
        break;
      case 'canary':
        timeline.canaries.push({ at, session: index(), ok: event.ok });
        break;
      case 'policy': {
        const { state } = event;
        if (state.s === 'outside-hours') {
          outside ??= { start: at, end: state.untilMs };
          outside.end = state.untilMs;
          break;
        }
        endOutsideHours(at);
        if (state.s === 'break' || state.s === 'cooldown') {
          // The same rest is recorded again when its end moves or a pause interrupts it.
          const current = rest[state.s];
          if (current && at < current.end) current.end = state.untilMs;
          else {
            const span = { start: at, end: state.untilMs };
            rest[state.s] = span;
            (state.s === 'break' ? timeline.breaks : timeline.cooldowns).push(span);
          }
        } else if (state.s === 'stopped') {
          const key = `${state.reason} ${state.resumeNotBeforeMs}`;
          if (!stopsSeen.has(key)) timeline.stops.push({ at, session: index(), reason: state.reason });
          stopsSeen.add(key);
        }
        break;
      }
    }
  }
  endSession(nowMs);
  timeline.active = subtract(union(timeline.sessions), union(timeline.paused, timeline.outsideHours));
  return timeline;
}
