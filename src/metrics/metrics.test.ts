// Golden figures on synthetic journals; the expected values are worked out by hand.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { JournalEvent, MetricsSnapshot, MinuteBucket } from '../contracts/index.ts';
import { computeMetrics } from './metrics.ts';
import * as j from './testing.ts';

/** Rounds away floating-point noise. */
const rounded = <T>(value: T): T =>
  JSON.parse(JSON.stringify(value), (_, v) => (typeof v === 'number' ? Math.round(v * 1e6) / 1e6 : v)) as T;

/** Nine minutes of one session: two captchas, a pause, a break, a canary miss and seven rows. */
const journal: JournalEvent[] = [
  j.sessionStarted(0),
  j.runState(0, 'running'),
  j.load(12, 2, { loadMs: 2000 }),
  j.finished(13, 2, 'FOUND', { ranks: [3, 3] }),
  j.load(30, 3, { numbered: 8 }),
  j.load(40, 3, { page: 2, loadMs: 3000, numbered: 10 }),
  j.finished(41, 3, 'NOT_IN_TOP_20', { notes: ['extension-highlight-differs: page 1 highlighted 4, matched none'] }),
  j.load(66, 4, { kind: 'captcha' }),
  j.attention(66),
  j.attentionEnded(96, 30),
  j.policy(96, { s: 'cooldown', untilMs: j.ms(156), reason: 'captcha' }),
  j.finished(97, 4, 'FOUND', { ranks: [5, 4] }),
  j.load(160, 5, { loadMs: 2000 }),
  j.finished(161, 5, 'FAILED', { failure: 'unexpected-page' }),
  j.runState(170, 'paused'),
  j.runState(230, 'running'),
  j.load(232, null, { numbered: 7 }),
  j.canary(232, false),
  j.finished(233, 6, 'SKIPPED'),
  j.policy(250, { s: 'break', untilMs: j.ms(370) }),
  j.load(380, 7, { kind: 'captcha' }),
  j.attention(380),
  j.attentionEnded(400, 20),
  j.policy(400, { s: 'cooldown', untilMs: j.ms(460), reason: 'captcha' }),
  j.load(470, 7, { page: 2, loadMs: 2000, numbered: 10 }),
  j.finished(471, 7, 'FOUND', { ranks: [null, 12], extensionActive: false }),
  j.load(490, 8, { loadMs: 4000 }),
  j.finished(491, 8, 'FOUND', { ranks: [1, 1] }),
  j.runState(540, 'finished'),
  j.sessionEnded(540),
];

test('the whole run: every figure', () => {
  const expected: MetricsSnapshot = {
    window: 'run',
    // 8 minutes of running: 9 minutes of session less 1 of pause.
    rowsDone: 7,
    rowsPerMin: 6 / 8,
    pageLoads: 9,
    pageLoadsPerMin: 9 / 8,
    pageLoadsPerRow: 8 / 6,
    captchas: 2,
    captchasPer100Loads: 200 / 9,
    captchasPerMin: 2 / 8,
    captchasPerHour: 15,
    loadsBetweenCaptchas: { last: 3, mean: 3 },
    solveMs: { median: 25_000, max: 30_000 },
    waitingForPersonMs: 50_000,
    breaks: 1,
    cooldowns: 2,
    backoffs: 2,
    storms: 0,
    hardBlocks: 0,
    outcomes: { FOUND: 4, NOT_IN_TOP_20: 1, FAILED: 1, SKIPPED: 1 },
    failuresByReason: { 'unexpected-page': 1 },
    loadMs: { p50: 2000, p90: 3200 },
    numberedPerPageMedian: 9,
    extensionAgreement: 2 / 3,
    highlightAgreement: 3 / 4,
    // Gaps of 17, 25 and 16 s; those over the captchas, the pause and the break are left out.
    gapS: { mean: 58 / 3, p10: 16.2, p90: 23.4, configuredMin: 12, configuredMax: 30 },
    canary: { checks: 1, misses: 1, last: false },
    etaMs: 12 * (480_000 / 6),
  };
  assert.deepEqual(rounded(computeMetrics(journal, j.ms(600), 12).run), rounded(expected));
});

test('the last 10 minutes: only what happened since', () => {
  const expected: MetricsSnapshot = {
    window: 'last10m',
    rowsDone: 2,
    rowsPerMin: 0.5,
    pageLoads: 3,
    pageLoadsPerMin: 0.75,
    pageLoadsPerRow: 1.5,
    captchas: 1,
    captchasPer100Loads: 100 / 3,
    captchasPerMin: 0.25,
    captchasPerHour: 15,
    loadsBetweenCaptchas: { last: 3, mean: 3 },
    solveMs: { median: 20_000, max: 20_000 },
    waitingForPersonMs: 20_000,
    breaks: 0,
    cooldowns: 1,
    backoffs: 1,
    storms: 0,
    hardBlocks: 0,
    outcomes: { FOUND: 2, NOT_IN_TOP_20: 0, FAILED: 0, SKIPPED: 0 },
    failuresByReason: {},
    loadMs: { p50: 2000, p90: 3600 },
    numberedPerPageMedian: 9.5,
    extensionAgreement: 1,
    highlightAgreement: 1,
    gapS: { mean: 16, p10: 16, p90: 16, configuredMin: 12, configuredMax: 30 },
    canary: { checks: 0, misses: 0, last: null },
    etaMs: null,
  };
  // From 300 s on, there are 4 minutes of session.
  assert.deepEqual(rounded(computeMetrics(journal, j.ms(900)).last10m), rounded(expected));
});

test('per-minute buckets carry the loads, captchas and the state that covered most of the minute', () => {
  const states: [MinuteBucket['state'], number, number][] = [
    ['running', 3, 0],
    ['paused', 1, 1], // the hand-off
    ['cooldown', 1, 0],
    ['paused', 1, 0],
    ['break', 0, 0],
    ['break', 0, 0],
    ['paused', 1, 1], // 20 s of hand-off ties with 20 s of cooldown
    ['cooldown', 1, 0],
    ['running', 1, 0],
  ];
  assert.deepEqual(
    computeMetrics(journal, j.ms(600)).minutes,
    states.map(([state, pageLoads, captchas], i) => ({
      minute: new Date(j.ms(60 * i)).toISOString(),
      pageLoads,
      captchas,
      state,
    })),
  );
});

test('events after the given time are ignored', () => {
  const { run, minutes } = computeMetrics(journal, j.ms(50));
  assert.equal(run.pageLoads, 3);
  assert.equal(run.rowsDone, 2);
  assert.equal(run.captchas, 0);
  assert.deepEqual(run.loadsBetweenCaptchas, { last: null, mean: null });
  assert.equal(minutes.length, 1);
});

test('an empty journal gives zeros and nulls', () => {
  const { run, minutes } = computeMetrics([], j.ms(0), 10);
  assert.equal(run.pageLoads, 0);
  assert.equal(run.rowsPerMin, 0);
  assert.equal(run.captchasPer100Loads, 0);
  assert.deepEqual(run.solveMs, { median: null, max: null });
  assert.deepEqual(run.gapS, { mean: null, p10: null, p90: null, configuredMin: 0, configuredMax: 0 });
  assert.equal(run.extensionAgreement, null);
  assert.equal(run.etaMs, null);
  assert.deepEqual(minutes, []);
});

test('a retried row counts once, by its latest result', () => {
  const { run } = computeMetrics(
    [
      j.sessionStarted(0),
      j.load(10, 2, { kind: 'unexpected' }),
      j.finished(11, 2, 'FAILED', { failure: 'navigation-error' }),
      j.load(30, 2),
      j.finished(31, 2),
    ],
    j.ms(60),
  );
  assert.deepEqual(run.outcomes, { FOUND: 1, NOT_IN_TOP_20: 0, FAILED: 0, SKIPPED: 0 });
  assert.deepEqual(run.failuresByReason, {});
  assert.equal(run.rowsDone, 1);
  assert.equal(run.rowsPerMin, 1);
});

test('storms and hard blocks are counted once however often the stop is recorded', () => {
  const storm = { s: 'stopped', reason: 'storm', resumeNotBeforeMs: j.ms(3600) } as const;
  const block = { s: 'stopped', reason: 'hard-block', resumeNotBeforeMs: j.ms(30_000) } as const;
  const { run } = computeMetrics(
    [
      j.sessionStarted(0),
      j.policy(10, storm),
      j.policy(11, { s: 'ready' }),
      j.policy(12, storm),
      j.sessionEnded(13),
      j.sessionStarted(4000),
      j.policy(4010, block),
      j.sessionEnded(4011),
    ],
    j.ms(5000),
  );
  assert.equal(run.storms, 1);
  assert.equal(run.hardBlocks, 1);
});

test('a consent hand-off and an unsolved captcha are waiting time, not solve times or backoffs', () => {
  const { run } = computeMetrics(
    [
      j.sessionStarted(0),
      j.load(10, 2, { kind: 'consent' }),
      j.attention(10, 'consent'),
      j.attentionEnded(25, 15),
      j.load(60, 3, { kind: 'captcha' }),
      j.attention(60),
      j.attentionEnded(960, 900, 'timeout'),
      j.runState(960, 'paused'),
    ],
    j.ms(2000),
  );
  assert.equal(run.waitingForPersonMs, 915_000);
  assert.deepEqual(run.solveMs, { median: null, max: null });
  assert.equal(run.backoffs, 0);
  // The pause after the time-out is not running time.
  assert.equal(run.captchasPerMin, 1 / 16);
});

test('a hand-off still waiting counts up to now', () => {
  const events = [j.sessionStarted(0), j.load(10, 2, { kind: 'captcha' }), j.attention(10)];
  const { run, last10m, minutes } = computeMetrics(events, j.ms(910));
  assert.equal(run.waitingForPersonMs, 900_000);
  assert.equal(last10m.waitingForPersonMs, 600_000);
  assert.equal(minutes.at(-1)?.state, 'paused');
});

test('a rest recorded again after a pause is one rest', () => {
  const rest = { s: 'break', untilMs: j.ms(300) } as const;
  const { run } = computeMetrics(
    [
      j.sessionStarted(0),
      j.policy(60, rest),
      j.runState(90, 'paused'),
      j.runState(120, 'running'),
      j.policy(121, rest),
      j.sessionEnded(400),
      j.sessionStarted(5000),
      j.policy(5000, { s: 'break', untilMs: j.ms(5200) }),
    ],
    j.ms(5100),
  );
  assert.equal(run.breaks, 2);
});

test('waiting for the allowed hours is neither running time nor a pacing gap', () => {
  const { run, minutes } = computeMetrics(
    [
      j.sessionStarted(0),
      j.load(10, 2),
      j.finished(11, 2),
      j.policy(60, { s: 'outside-hours', untilMs: j.ms(7260) }),
      j.load(7270, 3),
      j.finished(7271, 3),
      j.sessionEnded(7320),
    ],
    j.ms(8000),
  );
  assert.equal(run.rowsPerMin, 1);
  assert.equal(run.gapS.mean, null);
  assert.equal(minutes.filter((m) => m.state === 'paused').length, 120);
});

test('a crashed session ends at its last event, and the gap into the next one is not pacing', () => {
  const events = [
    j.sessionStarted(0),
    j.load(10, 2),
    j.finished(60, 2),
    j.sessionStarted(86_400, j.config(20, 40)),
    j.load(86_410, 3),
    j.load(86_435, 4, { loadMs: 5000 }),
    j.finished(86_460, 3),
  ];
  const { run, minutes } = computeMetrics(events, j.ms(86_460));
  assert.equal(run.rowsPerMin, 1);
  assert.deepEqual(run.gapS, { mean: 20, p10: 20, p90: 20, configuredMin: 20, configuredMax: 40 });
  assert.equal(minutes.length, 2); // one for each session, none for the day in between
});

test('a changed setting is the configured gap from then on', () => {
  const { run } = computeMetrics(
    [
      j.sessionStarted(0),
      { at: new Date(j.ms(5)).toISOString(), t: 'config-changed', keys: [], config: j.config(5, 9) },
    ],
    j.ms(10),
  );
  assert.equal(run.gapS.configuredMin, 5);
  assert.equal(run.gapS.configuredMax, 9);
});

test('with two tabs a gap is measured from the latest start or end before it', () => {
  const { run } = computeMetrics(
    [
      j.sessionStarted(0),
      // 10 to 30 s, and a second load starting at 22 s while it is in flight: 12 s after its start.
      j.load(25, 3, { loadMs: 3000 }),
      j.load(30, 2, { loadMs: 20_000 }),
    ],
    j.ms(60),
  );
  assert.equal(run.gapS.mean, 12);
});

/**
 * A steady run at about the default pace: one row every 25 s of searching, a second page for every other row, and a
 * 4 minute break every 60 loads. Returns its journal and the time its last row finishes.
 */
function steadyRun(rows: number): { events: JournalEvent[]; endS: number } {
  const events: JournalEvent[] = [j.sessionStarted(0), j.runState(0, 'running')];
  let t = 0;
  let loads = 0;
  const loadPage = (row: number, page: 1 | 2): void => {
    t += page === 1 ? 25 : 11;
    events.push(j.load(t, row, { page }));
    if (++loads % 60 === 0) {
      events.push(j.policy(t, { s: 'break', untilMs: j.ms(t + 240) }));
      t += 240;
    }
  };
  for (let row = 2; row < rows + 2; row++) {
    loadPage(row, 1);
    if (row % 2 === 0) loadPage(row, 2);
    events.push(j.finished(t, row));
  }
  return { events, endS: t };
}

test('the ETA of a steady run is within 10% of what it then takes', () => {
  const rows = 800;
  const { events, endS } = steadyRun(rows);
  const finishes = events.flatMap((e) => (e.t === 'row-finished' ? [(Date.parse(e.at) - j.START) / 1000] : []));
  // Every 7th row, falling before, in and after breaks, while over an hour of work remains. Nearer the end it
  // matters more whether one more break happens to fall in what is left.
  let checks = 0;
  for (let done = 60; done <= rows - 100; done += 7, checks++) {
    const now = finishes[done - 1];
    const { run } = computeMetrics(events, j.ms(now), rows - done);
    const actual = (endS - now) * 1000;
    const error = Math.abs((run.etaMs as number) - actual) / actual;
    assert.ok(error < 0.1, `after ${done} rows the ETA is off by ${(error * 100).toFixed(1)}%`);
  }
  assert.ok(checks > 90);
});

test('the ETA is null without a row count or a finished row, and 0 when none remain', () => {
  assert.equal(computeMetrics(journal, j.ms(600)).run.etaMs, null);
  assert.equal(computeMetrics([j.sessionStarted(0)], j.ms(60), 5).run.etaMs, null);
  assert.equal(computeMetrics(journal, j.ms(600), 0).run.etaMs, 0);
  const { run, last10m } = computeMetrics(journal, j.ms(600), 3);
  assert.equal(run.etaMs, last10m.etaMs);
});
