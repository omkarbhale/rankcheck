// Every figure of MetricsSnapshot, derived from the journal alone (docs/interfaces.md, "Metrics").
import { rowKeyId } from '../contracts/index.ts';
import type { ComputeMetrics, FailureReason, MetricsSnapshot, MinuteBucket, RowResult } from '../contracts/index.ts';
import { clip, duration, subtract, union, type Span } from './intervals.ts';
import { readTimeline, type Finished, type Load, type Timeline } from './timeline.ts';

const MINUTE_MS = 60_000;
const LAST_WINDOW_MS = 10 * MINUTE_MS;
/** How much recent running time the ETA is based on: long enough to hold a couple of breaks at the defaults. */
const ETA_WINDOW_MS = 60 * MINUTE_MS;
/** The engine's note on a row whose matched result is not the one the extension highlighted. */
const HIGHLIGHT_NOTE = 'extension-highlight-differs';
/** Loads looked back over for the one a gap is measured from; more than `concurrency.tabs` can overlap. */
const GAP_LOOKBACK = 8;

/** Linear interpolation between the closest ranks. */
function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const position = (sorted.length - 1) * p;
  const low = Math.floor(position);
  const next = sorted[low + 1] ?? sorted[low];
  return sorted[low] + (next - sorted[low]) * (position - low);
}

const mean = (values: readonly number[]): number | null =>
  values.length === 0 ? null : values.reduce((sum, v) => sum + v, 0) / values.length;

const ratio = (part: number, whole: number): number => (whole === 0 ? 0 : part / whole);

const share = <T>(items: readonly T[], test: (item: T) => boolean): number | null =>
  items.length === 0 ? null : items.filter(test).length / items.length;

/** The last result of each row, among those given. */
export function latestResults(finished: readonly Finished[]): RowResult[] {
  return [...new Map(finished.map((f) => [rowKeyId(f.result.key), f.result])).values()];
}

/**
 * Seconds between the latest earlier start or end of a load and the start of the next page-1 or canary load, which
 * is what `pacing.min_gap_s` and `max_gap_s` govern. A gap holding a break, cooldown, pause, hand-off, wait for
 * the allowed hours or session boundary says nothing about pacing and is left out.
 */
function searchGaps(timeline: Timeline): { at: number; seconds: number }[] {
  const interrupted = union(
    timeline.breaks,
    timeline.cooldowns,
    timeline.paused,
    timeline.outsideHours,
    timeline.attentions.map((a) => ({ start: a.start, end: a.at })),
  );
  const loads = [...timeline.loads].sort((a, b) => a.start - b.start);
  const gaps: { at: number; seconds: number }[] = [];
  loads.forEach((load, i) => {
    if (load.slot === 'page2') return;
    const earlier = loads.slice(Math.max(0, i - GAP_LOOKBACK), i).filter((l) => l.session === load.session);
    if (earlier.length === 0) return;
    const from = Math.max(...earlier.map((l) => (l.at <= load.start ? l.at : l.start)));
    if (clip(interrupted, from, load.start).length > 0) return;
    gaps.push({ at: load.start, seconds: (load.start - from) / 1000 });
  });
  return gaps;
}

/** Page loads from one captcha to the next, for the captchas `include` accepts. */
function captchaIntervals(loads: readonly Load[], include: (load: Load) => boolean): number[] {
  const intervals: number[] = [];
  let previous: number | null = null;
  loads.forEach((load, i) => {
    if (load.kind !== 'captcha') return;
    if (previous !== null && include(load)) intervals.push(i - previous);
    previous = i;
  });
  return intervals;
}

/** Remaining rows times the recent running time per searched row, breaks and captcha waits included. */
function eta(timeline: Timeline, remainingRows: number | undefined): number | null {
  if (remainingRows === undefined) return null;
  if (remainingRows === 0) return 0;
  let from = -Infinity;
  let spent = 0;
  for (let i = timeline.active.length - 1; i >= 0; i--) {
    const span = timeline.active[i];
    const length = span.end - span.start;
    if (spent + length >= ETA_WINDOW_MS) {
      from = span.end - (ETA_WINDOW_MS - spent);
      spent = ETA_WINDOW_MS;
      break;
    }
    spent += length;
  }
  const rows = timeline.finished.filter((f) => f.at > from && f.result.status !== 'SKIPPED').length;
  return rows === 0 || spent === 0 ? null : Math.round((remainingRows * spent) / rows);
}

function snapshot(
  window: MetricsSnapshot['window'],
  timeline: Timeline,
  from: number,
  gaps: readonly { at: number; seconds: number }[],
  etaMs: number | null,
): MetricsSnapshot {
  const inWindow = <T extends { at: number }>(items: readonly T[]): T[] => items.filter((i) => i.at > from);
  const activeMinutes = duration(clip(timeline.active, from, Infinity)) / MINUTE_MS;

  const results = latestResults(inWindow(timeline.finished));
  const outcomes = { FOUND: 0, NOT_IN_TOP_20: 0, FAILED: 0, SKIPPED: 0 };
  const failuresByReason: Partial<Record<FailureReason, number>> = {};
  for (const result of results) {
    outcomes[result.status]++;
    if (result.failure) failuresByReason[result.failure] = (failuresByReason[result.failure] ?? 0) + 1;
  }

  const loads = inWindow(timeline.loads);
  const rowLoads = loads.filter((l) => l.rowId !== null);
  const captchas = loads.filter((l) => l.kind === 'captcha').length;
  const captchasPerMin = ratio(captchas, activeMinutes);
  const intervals = captchaIntervals(timeline.loads, (l) => l.at > from);

  const attentions = inWindow(timeline.attentions);
  const solves = attentions.filter((a) => a.reason === 'captcha' && a.outcome === 'resolved').map((a) => a.waitedMs);
  const waitingForPersonMs = attentions.reduce((sum, a) => sum + a.at - Math.max(a.start, from), 0);

  const loadTimes = loads.map((l) => l.loadMs);
  const matches = results.flatMap((r) => (r.match && r.match.extensionRank !== null ? [r.match] : []));
  const highlightChecked = results.filter(
    (r) => (r.status === 'FOUND' || r.status === 'NOT_IN_TOP_20') && r.pages.some((p) => p.extensionActive),
  );
  const gapSeconds = gaps.filter((g) => g.at > from).map((g) => g.seconds);
  const canaries = inWindow(timeline.canaries);
  // A rest or a stop belongs to the window it started in.
  const started = (spans: readonly Span[]): number => spans.filter((s) => s.start > from).length;
  const stops = inWindow(timeline.stops);

  return {
    window,
    rowsDone: results.length,
    // Skipped rows take no time, so they are not throughput.
    rowsPerMin: ratio(results.length - outcomes.SKIPPED, activeMinutes),
    pageLoads: loads.length,
    pageLoadsPerMin: ratio(loads.length, activeMinutes),
    pageLoadsPerRow: ratio(rowLoads.length, new Set(rowLoads.map((l) => l.rowId)).size),
    captchas,
    captchasPer100Loads: ratio(captchas * 100, loads.length),
    captchasPerMin,
    captchasPerHour: captchasPerMin * 60,
    loadsBetweenCaptchas: { last: intervals.at(-1) ?? null, mean: mean(intervals) },
    solveMs: { median: percentile(solves, 0.5), max: solves.length === 0 ? null : Math.max(...solves) },
    waitingForPersonMs,
    breaks: started(timeline.breaks),
    cooldowns: started(timeline.cooldowns),
    backoffs: attentions.filter((a) => a.startedBackoff).length,
    storms: stops.filter((s) => s.reason === 'storm').length,
    hardBlocks: stops.filter((s) => s.reason === 'hard-block').length,
    outcomes,
    failuresByReason,
    loadMs: { p50: percentile(loadTimes, 0.5), p90: percentile(loadTimes, 0.9) },
    numberedPerPageMedian: percentile(
      loads.filter((l) => l.kind === 'results').map((l) => l.numberedCount),
      0.5,
    ),
    extensionAgreement: share(matches, (m) => m.extensionRank === m.builtinRank),
    highlightAgreement: share(highlightChecked, (r) => !r.notes.some((n) => n.startsWith(HIGHLIGHT_NOTE))),
    gapS: {
      mean: mean(gapSeconds),
      p10: percentile(gapSeconds, 0.1),
      p90: percentile(gapSeconds, 0.9),
      configuredMin: timeline.config?.pacing.min_gap_s ?? 0,
      configuredMax: timeline.config?.pacing.max_gap_s ?? 0,
    },
    canary: {
      checks: canaries.length,
      misses: canaries.filter((c) => !c.ok).length,
      last: canaries.at(-1)?.ok ?? null,
    },
    etaMs,
  };
}

/**
 * One bucket per UTC minute that a session touches; time between sessions has none. A bucket's state is the one
 * that covered most of it, `paused` including hand-offs and waiting for the allowed hours.
 */
function minuteBuckets(timeline: Timeline): MinuteBucket[] {
  const buckets = new Map<number, MinuteBucket>();
  const sessions = union(timeline.sessions);
  const paused = union(
    timeline.paused,
    timeline.outsideHours,
    timeline.attentions.map((a) => ({ start: a.start, end: a.at })),
  );
  const cooldown = subtract(union(timeline.cooldowns), paused);
  const rest = subtract(subtract(union(timeline.breaks), paused), cooldown);

  const minuteOf = (at: number): number => at - (at % MINUTE_MS);
  const minutes = timeline.sessions.flatMap((session) => {
    const first = minuteOf(session.start);
    const count = Math.max(1, Math.ceil((session.end - first) / MINUTE_MS));
    return Array.from({ length: count }, (_, i) => first + i * MINUTE_MS);
  });
  // A load can fall on the very end of a session, on the first instant of a minute.
  for (const start of [...minutes, ...timeline.loads.map((l) => minuteOf(l.at))]) {
    if (buckets.has(start)) continue;
    const covered = clip(sessions, start, start + MINUTE_MS);
    const during = (spans: readonly Span[]): number =>
      covered.reduce((sum, c) => sum + duration(clip(spans, c.start, c.end)), 0);
    const times = { paused: during(paused), cooldown: during(cooldown), break: during(rest), running: 0 };
    times.running = duration(covered) - times.paused - times.cooldown - times.break;
    let state: MinuteBucket['state'] = 'running';
    let most = 0;
    for (const candidate of ['paused', 'cooldown', 'break', 'running'] as const) {
      if (times[candidate] > most) [state, most] = [candidate, times[candidate]];
    }
    buckets.set(start, { minute: new Date(start).toISOString(), pageLoads: 0, captchas: 0, state });
  }
  for (const load of timeline.loads) {
    const bucket = buckets.get(minuteOf(load.at)) as MinuteBucket;
    bucket.pageLoads++;
    if (load.kind === 'captcha') bucket.captchas++;
  }
  return [...buckets].sort((a, b) => a[0] - b[0]).map(([, bucket]) => bucket);
}

export const computeMetrics: ComputeMetrics = (events, nowMs, remainingRows) => {
  const timeline = readTimeline(events, nowMs);
  const gaps = searchGaps(timeline);
  const etaMs = eta(timeline, remainingRows);
  return {
    run: snapshot('run', timeline, -Infinity, gaps, etaMs),
    last10m: snapshot('last10m', timeline, nowMs - LAST_WINDOW_MS, gaps, etaMs),
    minutes: minuteBuckets(timeline),
  };
};
