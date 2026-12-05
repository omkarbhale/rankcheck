import assert from 'node:assert/strict';
import test from 'node:test';
import type { Clock, DeepPartial, Config, PolicyDecision, SerpKind, SlotKind } from '../contracts/index.ts';
import { ConfigError } from '../contracts/index.ts';
import { testConfig } from '../engine/testing.ts';
import { insideHours, nextOpening, parseActiveHours } from './hours.ts';
import { createPolicy } from './policy.ts';
import { documentedDefaults, simulate } from './simulate.ts';
import { seededRng } from './virtual-clock.ts';

/** A local time, so the active-hours tests pass in any time zone. */
const START = new Date(2026, 11, 7, 9, 0, 0).getTime();
const MIN = 60_000;

const flush = () => new Promise((resolve) => setImmediate(resolve));

/** Time moves only through `advance`, which wakes sleepers in the order they are due. */
class ManualClock implements Clock {
  time = START;
  #sleepers: { at: number; wake: () => void }[] = [];
  now(): number {
    return this.time;
  }
  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const sleeper = { at: this.time + ms, wake: resolve };
      this.#sleepers.push(sleeper);
      signal?.addEventListener('abort', () => {
        this.#sleepers = this.#sleepers.filter((s) => s !== sleeper);
        reject(signal.reason);
      });
    });
  }
  async advance(ms: number): Promise<void> {
    const target = this.time + ms;
    for (;;) {
      await flush();
      const next = this.#sleepers.sort((a, b) => a.at - b.at)[0];
      if (!next || next.at > target) break;
      this.#sleepers.shift();
      this.time = next.at;
      next.wake();
    }
    this.time = target;
    await flush();
  }
  /** Runs sleepers until `done`, and returns when that was. */
  async until(done: () => boolean): Promise<number> {
    await flush();
    while (!done()) {
      const next = this.#sleepers.sort((a, b) => a.at - b.at)[0];
      assert.ok(next, 'nothing will ever wake the policy');
      await this.advance(next.at - this.time);
    }
    return this.time;
  }
}

/** Sections of the test config, which holds the documented defaults, with a patch over them. */
function config(patch: DeepPartial<Config> = {}): Config {
  const base = testConfig() as unknown as Record<string, object>;
  for (const [section, values] of Object.entries(patch)) base[section] = { ...base[section], ...(values as object) };
  return base as unknown as Config;
}

/** Fixed gaps and no breaks or storms, for tests about something else. */
const plain: DeepPartial<Config> = {
  pacing: { min_gap_s: 20, max_gap_s: 20, page2_min_gap_s: 5, page2_max_gap_s: 5, break_every_min: 1_000_000 },
  captcha: { cooldown_min_s: 100, cooldown_max_s: 100, storm_count: 99, storm_per_hour: 99 },
};

function setup(patch: DeepPartial<Config> = plain, seed = 7) {
  const clock = new ManualClock();
  const cfg = config(patch);
  const policy = createPolicy({ config: cfg, clock, rng: seededRng(seed) });

  const request = (kind: SlotKind = 'page1', controller = new AbortController()) => {
    const slot = {
      grantedAt: null as number | null,
      error: null as unknown,
      controller,
      promise: Promise.resolve(),
    };
    slot.promise = policy.acquireSlot(kind, controller.signal).then(
      () => void (slot.grantedAt = clock.time),
      (error) => void (slot.error = error),
    );
    return slot;
  };
  const report = (kind: SerpKind = 'results'): PolicyDecision =>
    policy.report({ t: 'page-loaded', kind, at: clock.time });
  /** Waits for a slot, loads at once, and returns how long the slot took and the state while waiting. */
  const load = async (kind: SlotKind = 'page1', result: SerpKind = 'results') => {
    const asked = clock.time;
    const slot = request(kind);
    const state = policy.state();
    await clock.until(() => slot.grantedAt !== null);
    const decision = report(result);
    return { waitedMs: slot.grantedAt! - asked, state, decision };
  };
  const solve = () => policy.report({ t: 'captcha-solved', at: clock.time, waitedMs: 0 });
  return { clock, cfg, policy, request, report, load, solve };
}

const within = (value: number, min: number, max: number) =>
  assert.ok(value >= min && value <= max, `${value} is not within ${min}..${max}`);

test('1,000 loads at the defaults: gaps in range with a mean near 21 s, breaks at the configured cadence', async () => {
  const h = setup({}, 1);
  const gaps: number[] = [];
  const breakAfter: number[] = [];
  let sinceBreak = 0;
  await h.load();
  sinceBreak++;
  for (let i = 1; i < 1000; i++) {
    h.clock.time += 3000; // work between two loads is part of the gap, not added to it
    const { waitedMs, state } = await h.load();
    const gap = (waitedMs + 3000) / 1000;
    if (state.s === 'break') {
      within(gap, 12 + 120, 30 + 360);
      breakAfter.push(sinceBreak);
      sinceBreak = 0;
    } else {
      assert.equal(state.s, 'waiting-gap');
      within(gap, 12, 30);
      gaps.push(gap);
    }
    sinceBreak++;
  }
  within(gaps.reduce((a, b) => a + b, 0) / gaps.length, 20.5, 21.5);
  within(breakAfter.length, 12, 24);
  for (const count of breakAfter) within(count, 40, 80);
  assert.ok(new Set(breakAfter).size > 5, 'the cadence is random');
});

test('page 2 has its own gap and the canary shares the page-1 gap', async () => {
  const h = setup();
  await h.load();
  assert.equal((await h.load('page2')).waitedMs, 5000);
  assert.equal((await h.load('canary')).waitedMs, 20_000);
});

test('the gap counts from the end of the previous load', async () => {
  const h = setup();
  const first = h.request();
  await h.clock.advance(8000);
  h.report();
  const second = h.request();
  await h.clock.until(() => second.grantedAt !== null);
  assert.equal(second.grantedAt! - first.grantedAt!, 28_000);
});

test('slots are granted first come, first served, up to concurrency.tabs in flight', async () => {
  const h = setup();
  const a = h.request('page1');
  const b = h.request('page1');
  const c = h.request('page2');
  await h.clock.advance(10 * MIN);
  assert.equal(a.grantedAt, START);
  assert.equal(b.grantedAt, null, 'one tab: the first load is still in flight');
  assert.deepEqual(h.policy.state(), { s: 'ready' });
  h.report();
  await h.clock.until(() => b.grantedAt !== null);
  assert.equal(c.grantedAt, null, 'a shorter page-2 gap does not jump the queue');
  h.report();
  await h.clock.until(() => c.grantedAt !== null);
});

test('two tabs never start page loads closer together than the gap', async () => {
  const h = setup({ ...plain, concurrency: { tabs: 2 } });
  const grants: number[] = [];
  const running: Promise<void>[] = [];
  const rng = seededRng(3);
  for (let tab = 0; tab < 2; tab++) {
    running.push(
      (async () => {
        for (let i = 0; i < 10; i++) {
          await h.policy.acquireSlot('page1', new AbortController().signal);
          grants.push(h.clock.time);
          await h.clock.sleep(Math.round(rng.next() * 60_000)); // loads often outlast the gap
          h.report();
        }
      })(),
    );
  }
  let finished = false;
  void Promise.all(running).then(() => (finished = true));
  await h.clock.until(() => finished);
  assert.equal(grants.length, 20);
  const between = grants.slice(1).map((at, i) => at - grants[i]!);
  for (const ms of between) assert.ok(ms >= 20_000, `${ms}`);
  assert.ok(between.includes(20_000), 'a second tab loads while the first is still in flight');
});

test('a withdrawn request keeps its wait: pausing neither restarts nor shortens the gap', async () => {
  const h = setup({ ...plain, pacing: { ...plain.pacing, min_gap_s: 10, max_gap_s: 60 } });
  await h.load();
  const first = h.request();
  const state = h.policy.state();
  assert.equal(state.s, 'waiting-gap');
  await h.clock.advance(4000);
  first.controller.abort(new Error('paused'));
  await first.promise;
  assert.equal((first.error as Error).message, 'paused');
  const second = h.request();
  assert.deepEqual(h.policy.state(), state);
  await h.clock.until(() => second.grantedAt !== null);
  assert.equal(second.grantedAt, state.s === 'waiting-gap' && state.untilMs);

  const aborted = new AbortController();
  aborted.abort(new Error('already'));
  const third = h.request('page1', aborted);
  await third.promise;
  assert.equal((third.error as Error).message, 'already');
});

test('aborting a signal two tabs share grants neither of them', async () => {
  const h = setup({ ...plain, concurrency: { tabs: 2 } });
  await h.load();
  const gate = new AbortController();
  const first = h.request('page1', gate);
  const second = h.request('page2', gate);
  await h.clock.advance(10_000); // the page-2 gap has passed, the page-1 gap ahead of it has not
  gate.abort(new Error('closed'));
  await Promise.all([first.promise, second.promise]);
  assert.equal(first.grantedAt, null);
  assert.equal(second.grantedAt, null);
});

test('the session cap holds until a new session or a higher cap, not any reconfiguration', async () => {
  const h = setup({ ...plain, pacing: { ...plain.pacing, max_searches_per_session: 2 } });
  await h.load();
  await h.load('page2');
  assert.deepEqual(h.policy.state(), { s: 'ready' });
  const over = h.request();
  assert.deepEqual(h.policy.state(), { s: 'session-cap' });
  h.policy.reconfigure(h.cfg); // a live change of something else must not reset the count
  await h.clock.advance(60 * MIN);
  assert.equal(over.grantedAt, null);
  over.controller.abort(new Error('stopping'));
  await over.promise;
  assert.deepEqual(h.policy.state(), { s: 'session-cap' });
  assert.deepEqual(h.policy.canResume(h.clock.time), { ok: true });

  h.policy.startSession();
  assert.deepEqual(h.policy.state(), { s: 'ready' });
  await h.load();
  await h.load();
  const again = h.request();
  assert.deepEqual(h.policy.state(), { s: 'session-cap' });
  h.policy.reconfigure(config({ ...plain, pacing: { ...plain.pacing, max_searches_per_session: 3 } }));
  await h.clock.until(() => again.grantedAt !== null);
});

test('active hours: a load waits for the window to open', async () => {
  const h = setup({ ...plain, pacing: { ...plain.pacing, active_hours: '08:30-18:30' } });
  await h.load();
  h.clock.time = new Date(2026, 11, 7, 18, 29, 50).getTime();
  const slot = h.request();
  await flush();
  assert.equal(slot.grantedAt, h.clock.time, 'still open');
  h.report();
  const late = h.request();
  // The gap ends after the window has closed, and from then the wait is for the morning.
  await h.clock.advance(15_000);
  const opening = new Date(2026, 11, 8, 8, 30).getTime();
  assert.deepEqual(h.policy.state(), { s: 'outside-hours', untilMs: opening });
  await h.clock.until(() => late.grantedAt !== null);
  assert.equal(late.grantedAt, opening);
});

test('active hours parsing, windows across midnight, and invalid values', () => {
  const at = (h: number, m = 0) => new Date(2026, 11, 7, h, m).getTime();
  assert.equal(parseActiveHours(''), null);
  assert.deepEqual(parseActiveHours(' 8:30 - 24:00 '), { start: 510, end: 1440 });
  const night = parseActiveHours('22:00-06:00');
  assert.deepEqual(
    [21, 22, 23, 0, 5, 6].map((h) => insideHours(night, at(h))),
    [false, true, true, true, true, false],
  );
  assert.equal(nextOpening(night, at(12)), at(22));
  assert.equal(nextOpening(night, at(23)), at(23));
  assert.equal(nextOpening(parseActiveHours('08:30-18:30'), at(7)), at(8, 30));
  for (const text of ['8-18', '25:00-26:00', '08:00-08:00', '08:60-09:00', 'always']) {
    assert.throws(() => parseActiveHours(text), ConfigError, text);
  }
});

test('a solved captcha: cooldown, then longer gaps for backoff_searches loads', async () => {
  const h = setup({ ...plain, captcha: { ...plain.captcha, backoff_factor: 1.5, backoff_searches: 3 } });
  await h.load('page1', 'captcha');
  await h.clock.advance(30_000); // the person solves it
  assert.deepEqual(h.solve(), { action: 'continue' });
  const cooldown = { s: 'cooldown', untilMs: h.clock.time + 100_000, reason: 'captcha' };
  assert.deepEqual(h.policy.state(), cooldown);
  const first = await h.load('page2');
  assert.deepEqual(first.state, cooldown);
  assert.equal(first.waitedMs, 100_000);
  assert.equal((await h.load()).waitedMs, 30_000);
  assert.equal((await h.load('page2')).waitedMs, 7500);
  assert.equal((await h.load()).waitedMs, 20_000, 'three loads were slowed');
});

test('an unsolved captcha pauses everything', () => {
  const h = setup();
  assert.deepEqual(h.policy.report({ t: 'captcha-timeout', at: START }), {
    action: 'pause-all',
    reason: 'captcha-timeout',
  });
});

const storms: DeepPartial<Config> = {
  ...plain,
  captcha: { ...plain.captcha, storm_count: 2, storm_within_searches: 15, storm_per_hour: 3, storm_cooldown_min: 60 },
};

test('storm: storm_count captchas within storm_within_searches loads', async () => {
  const h = setup(storms);
  assert.deepEqual((await h.load('page1', 'captcha')).decision, { action: 'continue' });
  for (let i = 0; i < 13; i++) await h.load();
  const { decision } = await h.load('page1', 'captcha'); // loads 1 and 15
  const until = h.clock.time + 60 * MIN;
  assert.deepEqual(decision, { action: 'stop-run', reason: 'storm', resumeNotBeforeMs: until });
  assert.deepEqual(h.policy.state(), { s: 'stopped', reason: 'storm', resumeNotBeforeMs: until });

  const refused = h.request();
  await refused.promise;
  assert.match((refused.error as Error).message, /stopped: storm/);
});

test('no storm when the captchas are further apart in loads and in time', async () => {
  const h = setup(storms);
  await h.load('page1', 'captcha');
  h.clock.time += 61 * MIN;
  for (let i = 0; i < 14; i++) await h.load();
  assert.deepEqual((await h.load('page1', 'captcha')).decision, { action: 'continue' }); // loads 1 and 16
});

test('storm: storm_per_hour captchas within 60 minutes', async () => {
  const h = setup(storms);
  for (let n = 1; n <= 3; n++) {
    const { decision } = await h.load('page1', 'captcha');
    assert.equal(decision.action, n < 3 ? 'continue' : 'stop-run', `captcha ${n}`);
    if (n === 3) break;
    for (let i = 0; i < 20; i++) await h.load(); // too far apart in loads, 7 minutes apart in time
  }

  const slow = setup(storms);
  for (let n = 1; n <= 3; n++) {
    assert.deepEqual((await slow.load('page1', 'captcha')).decision, { action: 'continue' });
    for (let i = 0; i < 20; i++) await slow.load();
    slow.clock.time += 25 * MIN; // never three inside an hour
  }
});

test('a stop rejects the other tabs that are waiting', async () => {
  const h = setup({ ...storms, concurrency: { tabs: 2 }, captcha: { storm_count: 1 } });
  const first = h.request();
  const waiting = h.request();
  await first.promise;
  h.report('captcha');
  await waiting.promise;
  assert.match((waiting.error as Error).message, /storm/);
});

test('canResume before and after the cooldown, and the stop outlives an early new session', async () => {
  const h = setup({ ...storms, captcha: { ...storms.captcha, storm_count: 1 } });
  await h.load('page1', 'captcha');
  const until = h.clock.time + 60 * MIN;
  assert.deepEqual(h.policy.canResume(until - 1), { ok: false, untilMs: until, reason: 'storm' });
  assert.deepEqual(h.policy.canResume(until), { ok: true });

  h.policy.startSession();
  assert.equal(h.policy.state().s, 'stopped');
  h.clock.time = until;
  assert.equal(h.policy.state().s, 'stopped', 'only a new session leaves it');
  h.policy.startSession();
  assert.deepEqual(h.policy.state(), { s: 'ready' });
  await h.load();
});

test('a hard block stops with its own cooldown, and outlasts a storm', async () => {
  const h = setup(storms);
  const { decision } = await h.load('page1', 'hard-block');
  const until = h.clock.time + 360 * MIN;
  assert.deepEqual(decision, { action: 'stop-run', reason: 'hard-block', resumeNotBeforeMs: until });
  assert.deepEqual(h.policy.canResume(h.clock.time), { ok: false, untilMs: until, reason: 'hard-block' });

  // During a hand-off it is reported without a slot, possibly after a storm.
  const after = setup({ ...storms, captcha: { ...storms.captcha, storm_count: 1 } });
  await after.load('page1', 'captcha');
  const upgraded = after.report('hard-block');
  assert.equal(upgraded.action === 'stop-run' && upgraded.reason, 'hard-block');
  // A later, shorter stop does not replace it.
  const kept = after.report('captcha');
  assert.equal(kept.action === 'stop-run' && kept.reason, 'hard-block');
});

test('a new session skips neither the gap, the cooldown nor the captcha history', async () => {
  const h = setup(storms);
  await h.load('page1', 'captcha');
  h.solve();
  h.policy.startSession();
  const { waitedMs, decision } = await h.load('page1', 'captcha');
  assert.equal(waitedMs, 100_000);
  assert.equal(decision.action, 'stop-run');
});

test('consecutive canary misses stop the run; a pass starts the count again', () => {
  const h = setup();
  const canary = (ok: boolean) => h.policy.report({ t: 'canary', ok, at: h.clock.time });
  for (const ok of [false, true, false]) assert.deepEqual(canary(ok), { action: 'continue' });
  assert.deepEqual(canary(false), { action: 'stop-run', reason: 'canary', resumeNotBeforeMs: START });
  assert.deepEqual(h.policy.canResume(START), { ok: true }, 'no cooldown is configured for the canary');
  h.policy.startSession();
  assert.deepEqual(h.policy.state(), { s: 'ready' });
});

test('a finished row changes nothing', () => {
  const h = setup();
  assert.deepEqual(h.policy.report({ t: 'row-finished', status: 'FAILED', at: START }), { action: 'continue' });
});

test('live reconfiguration takes effect on the next slot, including the one being waited for', async () => {
  const h = setup();
  await h.load();
  const slot = h.request();
  await h.clock.advance(3000);
  const faster = config({ ...plain, pacing: { ...plain.pacing, min_gap_s: 5, max_gap_s: 5 } });
  h.policy.reconfigure(faster);
  await h.clock.until(() => slot.grantedAt !== null);
  assert.equal(slot.grantedAt, START + 5000);

  const second = h.request();
  h.report();
  const third = h.request();
  await h.clock.advance(MIN);
  assert.equal(third.grantedAt, null);
  assert.ok(second.grantedAt !== null);
  h.policy.reconfigure(config({ ...plain, concurrency: { tabs: 2 } }));
  await h.clock.until(() => third.grantedAt !== null);
});

test('the estimate script reads the documented defaults and gives 8 to 10 hours for 800 rows', async () => {
  const documented = documentedDefaults();
  const { pacing, captcha, concurrency } = testConfig();
  // The parser's tables have no prototype, which a strict comparison would count as a difference.
  assert.deepEqual({ ...documented.pacing }, pacing);
  assert.deepEqual({ ...documented.captcha }, { ...captcha, solve_timeout_s: 900 });
  assert.deepEqual({ ...documented.concurrency }, concurrency);

  const expected = await simulate(800, 0.5);
  assert.equal(expected.pageLoads, 1200);
  assert.equal(expected.breaks, 19);
  within(expected.hours, 8, 10);
  // Single random runs scatter around it.
  for (let seed = 1; seed <= 20; seed++) {
    within((await simulate(800, 0.5, seed)).hours, expected.hours - 0.4, expected.hours + 0.4);
  }
});
