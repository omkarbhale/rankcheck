import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { InputRow, JournalEvent, RowResult } from '../contracts/index.ts';
import { rowKeyId } from '../contracts/index.ts';
import { createEngine } from './engine.ts';
import { captcha, FakePolicy, harness, inputRow, solve, START, until, type PageScript } from './testing.ts';

type Harness = Awaited<ReturnType<typeof harness>>;

const found: PageScript = { hosts: ['a.test', 'example.com', 'b.test'] };
const missing: PageScript = { hosts: ['a.test', 'b.test', 'c.test'] };

/** Compares the journal with src/engine/golden/<name>.jsonl. UPDATE_GOLDEN=1 rewrites the files. */
function golden(h: Harness, name: string): void {
  const path = fileURLToPath(new URL(`./golden/${name}.jsonl`, import.meta.url));
  const actual = h.journal.events
    .map((e) => JSON.stringify('config' in e ? { ...e, config: '<config>' } : e) + '\n')
    .join('');
  if (process.env.UPDATE_GOLDEN) writeFileSync(path, actual);
  assert.equal(actual, readFileSync(path, 'utf8'));
}

async function run(h: Harness, rows: InputRow[], resume = new Map<string, RowResult>()): Promise<void> {
  await h.engine.open(h.runFolder, rows, resume);
  await h.engine.start();
}

const ended = (h: Harness) => until(h.engine, (s) => s.phase === 'finished' || s.phase === 'stopped', 'the end');
const paused = (h: Harness) => until(h.engine, (s) => s.phase === 'paused', 'a pause');
const events = <T extends JournalEvent['t']>(h: Harness, t: T) =>
  h.journal.events.filter((e): e is Extract<JournalEvent, { t: T }> => e.t === t);
const shots = (h: Harness) => readdirSync(join(h.runFolder, 'screenshots')).sort();
const loads = (h: Harness) => h.browser.navigations.map((n) => `${n.keyword} p${n.page}`);
const outcomes = (h: Harness) => h.finished.map((r) => `${r.key.row} ${r.status} ${r.failure ?? r.rank ?? ''}`.trim());

test('found on page 1: one load', async () => {
  const h = await harness();
  h.browser.script['red shoes'] = [found];
  await run(h, [inputRow(2, 'red shoes')]);
  await ended(h);

  assert.deepEqual(loads(h), ['red shoes p1']);
  assert.equal(h.browser.navigations[0]?.url, 'https://www.google.com/search?q=red+shoes&hl=en');
  const result = h.finished[0] as RowResult;
  assert.equal(result.status, 'FOUND');
  assert.equal(result.rank, 2);
  assert.equal(result.rankSource, 'extension');
  assert.equal(result.match?.positionOnPage, 2);
  assert.equal(result.attempt, 1);
  assert.deepEqual(shots(h), ['0002-p1-red-shoes.jpg']);
  assert.equal(result.pages[0]?.screenshot, 'screenshots/0002-p1-red-shoes.jpg');
  assert.equal(h.browser.decorations[0]?.highlightIndex, 1);
  assert.match(h.browser.decorations[0]?.banner ?? '', /^rankcheck · row 2 · "red shoes" · google\.com hl=en · /);
  assert.match(h.browser.decorations[0]?.banner ?? '', /page 1 · found at 2 \(extension\)$/);
  assert.equal(h.browser.decorations[0]?.fallbackNumbers, null);
  assert.deepEqual(h.browser.log, ['launch', 'sites example.com', 'block tab1 example.com', 'close']);
  assert.equal(h.engine.status().phase, 'finished');
  assert.equal(h.engine.status().counts.FOUND, 1);
  golden(h, 'found-page1');
});

test('found on page 2: two loads and the rank from page 2', async () => {
  const h = await harness();
  h.browser.script.boots = [missing, { hosts: ['a.test', 'b.test', 'shop.example.com'], correctedQuery: 'boot' }];
  await run(h, [inputRow(3, 'boots')]);
  await ended(h);

  assert.deepEqual(loads(h), ['boots p1', 'boots p2']);
  const [first, second] = h.browser.navigations;
  assert.equal(second?.url, 'https://www.google.com/search?q=boots&start=10&sa=N');
  assert.equal(second?.referrer, first?.url);
  assert.deepEqual(h.policy.grants, ['page1', 'page2']);
  const result = h.finished[0] as RowResult;
  assert.equal(result.rank, 13);
  assert.equal(result.match?.page, 2);
  assert.equal(result.match?.positionOnPage, 3);
  assert.deepEqual(result.notes, ['corrected-query: boot']);
  // Decisive: only the page it was found on is kept.
  assert.deepEqual(shots(h), ['0003-p2-boots.jpg']);
  assert.deepEqual(
    result.pages.map((p) => p.screenshot),
    [null, 'screenshots/0003-p2-boots.jpg'],
  );
  assert.equal(result.checkedAt, result.pages[1]?.loadedAt);
  golden(h, 'found-page2');
});

test('not found: two loads, two screenshots, start=10 when there is no Next link', async () => {
  const h = await harness();
  h.browser.script.boots = [{ ...missing, nextPageHref: null }, missing];
  await run(h, [inputRow(4, 'boots')]);
  await ended(h);

  assert.equal(h.browser.navigations[1]?.url, 'https://www.google.com/search?q=boots&hl=en&start=10');
  assert.deepEqual(outcomes(h), ['4 NOT_IN_TOP_20']);
  assert.deepEqual(shots(h), ['0004-p1-boots.jpg', '0004-p2-boots.jpg']);
  golden(h, 'not-found');
});

test('a captcha mid-row resumes with the page that is then loaded', async () => {
  const h = await harness();
  h.browser.script.boots = [missing, captcha];
  const seen: unknown[] = [];
  h.bridge.onStart = (tab) => {
    seen.push(h.engine.status().phase, h.engine.status().attention);
    solve(tab, found, 10);
  };
  await run(h, [inputRow(5, 'boots')]);
  await ended(h);

  assert.deepEqual(seen, ['attention', { reason: 'captcha', sinceMs: START }]);
  // No further request after the captcha.
  assert.deepEqual(loads(h), ['boots p1', 'boots p2']);
  assert.deepEqual(outcomes(h), ['5 FOUND 12']);
  assert.equal(h.finished[0]?.pages[1]?.kind, 'results');
  assert.equal(h.bridge.started.length, 1);
  assert.equal(h.bridge.stopped, 1);
  assert.deepEqual(h.channel.sent, [{ type: 'ended', outcome: 'resolved' }]);
  assert.ok(h.policy.inputs.some((i) => i.t === 'captcha-solved'));
  assert.ok(h.phases.includes('attention'));
  golden(h, 'captcha-resolved');
});

test('a consent page is handed over too, without counting as a captcha', async () => {
  const h = await harness();
  h.browser.script.boots = [{ kind: 'consent' }];
  h.bridge.onStart = (tab) => solve(tab, found);
  await run(h, [inputRow(5, 'boots')]);
  await ended(h);

  assert.deepEqual(outcomes(h), ['5 FOUND 2']);
  assert.equal(events(h, 'attention')[0]?.reason, 'consent');
  assert.ok(!h.policy.inputs.some((i) => i.t === 'captcha-solved'));
});

test('a captcha timeout fails the row and pauses the run until resumed', async () => {
  const h = await harness({ retry: { auto_retry_at_end: false } });
  h.browser.script.boots = [captcha];
  h.browser.script.hats = [found];
  await run(h, [inputRow(2, 'boots'), inputRow(3, 'hats')]);
  await until(h.engine, (s) => s.phase === 'paused' && s.counts.FAILED === 1, 'the timeout');

  assert.deepEqual(outcomes(h), ['2 FAILED captcha-timeout']);
  assert.match(h.engine.status().message ?? '', /not solved in time/);
  assert.deepEqual(h.channel.sent, [{ type: 'ended', outcome: 'timeout' }]);
  assert.ok(h.policy.inputs.some((i) => i.t === 'captcha-timeout'));
  assert.equal(events(h, 'attention-ended')[0]?.waitedMs, 5000);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(loads(h), ['boots p1'], 'nothing goes on behind the person');

  assert.deepEqual(await h.engine.resume(), { ok: true });
  await ended(h);
  assert.deepEqual(outcomes(h), ['2 FAILED captcha-timeout', '3 FOUND 2']);
  golden(h, 'captcha-timeout');
});

test('a captcha storm stops the run, and resuming is refused until the cooldown ends', async () => {
  const h = await harness();
  const until0 = START + 3_600_000;
  h.browser.script.boots = [captcha];
  h.bridge.onStart = (tab) => solve(tab, missing);
  h.policy.decide = (input) =>
    input.t === 'captcha-solved'
      ? { action: 'stop-run', reason: 'storm', resumeNotBeforeMs: until0 }
      : { action: 'continue' };
  await run(h, [inputRow(2, 'boots'), inputRow(3, 'hats')]);
  await ended(h);

  // The solved page is used, but page 2 is never requested.
  assert.deepEqual(loads(h), ['boots p1']);
  assert.deepEqual(outcomes(h), ['2 FAILED storm-stop']);
  assert.equal(h.engine.status().phase, 'stopped');
  assert.match(h.engine.status().message ?? '', /captcha storm\. Resume after /);
  assert.equal(h.engine.status().counts.pending, 1);
  assert.equal(h.browser.log.at(-1), 'close');
  golden(h, 'storm-stop');

  h.policy.resumeAllowed = { ok: false, untilMs: until0, reason: 'storm' };
  const refused = await h.engine.resume();
  assert.equal(refused.ok, false);
  assert.match(refused.reason ?? '', /captcha storm/);

  // After a restart of the application the journal still holds the cooldown.
  const restarted = createEngine({ ...h, policy: new FakePolicy() });
  await restarted.open(h.runFolder, [inputRow(3, 'hats')], new Map());
  await assert.rejects(restarted.start(), /captcha storm/);

  h.policy.resumeAllowed = { ok: true };
  h.clock.time = until0;
  h.policy.decide = () => ({ action: 'continue' });
  assert.deepEqual(await h.engine.resume(), { ok: true });
  await ended(h);
  // Rows failed by a storm are not retried automatically.
  assert.deepEqual(outcomes(h), ['2 FAILED storm-stop', '3 NOT_IN_TOP_20']);
  assert.equal(await h.engine.retryFailed(), 1);
});

test('a storm on a page that already decides the row keeps the result', async () => {
  const h = await harness();
  h.browser.script.boots = [captcha];
  h.bridge.onStart = (tab) => solve(tab, found);
  h.policy.decide = (input) =>
    input.t === 'captcha-solved'
      ? { action: 'stop-run', reason: 'storm', resumeNotBeforeMs: START + 1000 }
      : { action: 'continue' };
  await run(h, [inputRow(2, 'boots'), inputRow(3, 'hats')]);
  await ended(h);
  assert.deepEqual(outcomes(h), ['2 FOUND 2']);
  assert.equal(h.engine.status().phase, 'stopped');
});

test('a storm decided on the captcha page itself asks nobody', async () => {
  const h = await harness();
  h.browser.script.boots = [captcha];
  h.policy.decide = (input) =>
    input.t === 'page-loaded' && input.kind === 'captcha'
      ? { action: 'stop-run', reason: 'storm', resumeNotBeforeMs: START + 1000 }
      : { action: 'continue' };
  await run(h, [inputRow(2, 'boots')]);
  await ended(h);
  assert.deepEqual(outcomes(h), ['2 FAILED storm-stop']);
  assert.equal(h.bridge.started.length, 0);
});

test('HTTP 429 without a captcha is a hard block; with one it is a captcha', async () => {
  const h = await harness();
  h.browser.script.boots = [{ kind: 'captcha', httpStatus: 429 }];
  h.browser.script.hats = [{ kind: 'unexpected', httpStatus: 429 }];
  h.bridge.onStart = (tab) => solve(tab, found);
  h.policy.decide = (input) =>
    input.t === 'page-loaded' && input.kind === 'hard-block'
      ? { action: 'stop-run', reason: 'hard-block', resumeNotBeforeMs: START + 1000 }
      : { action: 'continue' };
  await run(h, [inputRow(2, 'boots'), inputRow(3, 'hats'), inputRow(4, 'caps')]);
  await ended(h);
  assert.deepEqual(outcomes(h), ['2 FOUND 2', '3 FAILED hard-block']);
  assert.equal(h.engine.status().phase, 'stopped');
  assert.equal(events(h, 'run-state').at(-1)?.reason, 'hard-block');
});

test('a layout change fails the row and pauses the run', async () => {
  const h = await harness({ retry: { auto_retry_at_end: false } });
  h.browser.script.boots = [{ items: [], resultTitleCount: 8 }];
  await run(h, [inputRow(2, 'boots'), inputRow(3, 'hats')]);
  await until(h.engine, (s) => s.phase === 'paused' && s.counts.FAILED === 1, 'the pause');

  assert.deepEqual(outcomes(h), ['2 FAILED layout-changed']);
  assert.match(h.engine.status().message ?? '', /layout/);
  assert.deepEqual(shots(h), ['0002-p1-boots.jpg']);
  assert.equal(h.engine.status().counts.pending, 1);
  golden(h, 'layout-changed');
  await h.engine.stop();
  assert.equal(h.engine.status().phase, 'stopped');
});

test('extension numbers missing: pause when required, own numbers when not', async () => {
  const required = await harness({ retry: { auto_retry_at_end: false } });
  required.browser.script.boots = [{ ...found, extensionActive: false }];
  await run(required, [inputRow(2, 'boots')]);
  await until(required.engine, (s) => s.phase === 'paused' && s.counts.FAILED === 1, 'the pause');
  assert.deepEqual(outcomes(required), ['2 FAILED extension-missing']);
  await required.engine.stop();

  const optional = await harness({ extension: { required: false } });
  optional.browser.script.boots = [{ ...found, extensionActive: false }];
  await run(optional, [inputRow(2, 'boots')]);
  await ended(optional);
  assert.deepEqual(outcomes(optional), ['2 FOUND 2']);
  assert.equal(optional.finished[0]?.rankSource, 'builtin');
  assert.equal(optional.browser.decorations[0]?.fallbackNumbers?.start, 0);
});

test('an extension that does not load pauses at once, and resume relaunches', async () => {
  const h = await harness();
  h.browser.script.boots = [found];
  h.browser.extensionLoads = false;
  await run(h, [inputRow(2, 'boots')]);
  await paused(h);
  assert.match(h.engine.status().message ?? '', /no extension folder/);
  assert.deepEqual(loads(h), []);
  assert.equal((await h.engine.resume()).ok, false);

  h.browser.extensionLoads = true;
  assert.deepEqual(await h.engine.resume(), { ok: true });
  await ended(h);
  assert.deepEqual(outcomes(h), ['2 FOUND 2']);
});

test('two unexpected pages in a row pause the run', async () => {
  const h = await harness({ retry: { auto_retry_at_end: false } });
  for (const keyword of ['a', 'b', 'c']) h.browser.script[keyword] = [{ kind: 'unexpected' }];
  await run(h, [inputRow(2, 'a'), inputRow(3, 'b'), inputRow(4, 'c')]);
  await until(h.engine, (s) => s.phase === 'paused' && s.counts.FAILED === 2, 'the pause');
  assert.deepEqual(outcomes(h), ['2 FAILED unexpected-page', '3 FAILED unexpected-page']);
  assert.deepEqual(shots(h), ['0002-p1-a.jpg', '0003-p1-b.jpg']);
  await h.engine.stop();
});

test('a navigation error is retried once after the gap, then fails the row and is retried at the end', async () => {
  const h = await harness();
  const error: PageScript = { navError: 'net::ERR_TIMED_OUT' };
  h.browser.script.flaky = [[error, found]];
  h.browser.script.dead = [error];
  await run(h, [inputRow(2, 'flaky'), inputRow(3, 'dead'), inputRow(4, 'x')]);
  await ended(h);

  assert.deepEqual(outcomes(h), [
    '2 FOUND 2',
    '3 FAILED navigation-error',
    '4 NOT_IN_TOP_20',
    '3 FAILED navigation-error',
  ]);
  assert.equal(h.finished.at(-1)?.attempt, 2);
  assert.equal(loads(h).filter((l) => l === 'dead p1').length, 4);
  assert.equal(await h.engine.retryFailed(), 0, 'max_attempts is reached');
});

test('retryFailed queues failed rows again after the run finished', async () => {
  const h = await harness({ retry: { auto_retry_at_end: false } });
  h.browser.script.boots = [[{ broken: true }, found]];
  await run(h, [inputRow(2, 'boots')]);
  await ended(h);
  assert.deepEqual(outcomes(h), ['2 FAILED internal-error']);
  assert.deepEqual(h.finished[0]?.notes, ['analysis exploded']);
  assert.equal(h.policy.inFlight, 0, 'the slot was given back');

  assert.equal(await h.engine.retryFailed(), 1);
  assert.equal(h.engine.status().phase, 'stopped');
  assert.equal(h.engine.status().counts.pending, 1);
  await h.engine.start();
  await ended(h);
  assert.deepEqual(outcomes(h).at(-1), '2 FOUND 2');
});

test('rows without a keyword or domain are skipped without a load', async () => {
  const h = await harness({ input: { skip_rows_with_ranking: true } });
  const ranked = { ...inputRow(4, 'ranked'), existingRanking: 7 };
  await run(h, [inputRow(2, ''), inputRow(3, 'x', null), ranked]);
  await ended(h);
  assert.deepEqual(
    h.finished.map((r) => `${r.status} ${r.skip}`),
    ['SKIPPED empty-keyword', 'SKIPPED invalid-url', 'SKIPPED has-ranking'],
  );
  assert.deepEqual(loads(h), []);
});

test('the site list and blocked domains follow the row domain', async () => {
  const h = await harness();
  await run(h, [inputRow(2, 'a'), inputRow(3, 'b'), inputRow(4, 'c', 'other.org')]);
  await ended(h);
  assert.deepEqual(h.browser.log.slice(1, -1), [
    'sites example.com',
    'block tab1 example.com',
    'sites other.org',
    'block tab1 other.org',
  ]);
});

test("the extension's highlight disagreeing is noted", async () => {
  const h = await harness();
  const items = ['a.test', 'example.com'].map((host, index) => ({
    index,
    builtinRank: index + 1,
    extensionRank: index + 1,
    extensionHighlighted: index === 0,
    shownUrl: host,
    host,
    title: host,
    text: host,
  }));
  h.browser.script.boots = [{ items }];
  await run(h, [inputRow(2, 'boots')]);
  await ended(h);
  assert.deepEqual(h.finished[0]?.notes, ['extension-highlight-differs: page 1 highlighted 1, matched 2']);
  assert.equal(h.finished[0]?.match?.extensionHighlightRank, 1);
});

test('pause and resume during a gap', async () => {
  const h = await harness();
  h.browser.script.boots = [missing, found];
  h.policy.hold();
  await run(h, [inputRow(2, 'boots')]);
  await until(h.engine, () => h.policy.waiting === 1, 'the gap');
  assert.equal(h.engine.status().policy.s, 'waiting-gap');

  await h.engine.pause();
  await paused(h);
  assert.equal(h.policy.waiting, 0, 'the slot request is withdrawn');
  h.policy.release();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(loads(h), []);

  h.policy.hold();
  await h.engine.resume();
  await until(h.engine, () => h.policy.waiting === 1, 'the gap again');
  h.policy.release();
  await ended(h);
  assert.deepEqual(outcomes(h), ['2 FOUND 12']);
  assert.deepEqual(
    events(h, 'run-state').map((e) => `${e.state} ${e.by}`),
    ['running user', 'paused user', 'running user', 'finished user'],
  );
  assert.ok(events(h, 'policy').some((e) => e.state.s === 'waiting-gap'));
});

test('stop leaves the undecided row unfinished, and start picks it up again', async () => {
  const h = await harness();
  h.browser.script.boots = [missing, found];
  h.policy.decide = (input) => {
    if (input.t === 'page-loaded' && h.policy.grants.length === 1) h.policy.hold();
    return { action: 'continue' };
  };
  await run(h, [inputRow(2, 'boots')]);
  await until(h.engine, () => h.policy.waiting === 1, 'the page-2 gap');
  await h.engine.stop();
  assert.equal(h.engine.status().phase, 'stopped');
  assert.deepEqual(outcomes(h), []);
  assert.equal(h.engine.status().counts.pending, 1);
  assert.equal(h.journal.events.at(-1)?.t, 'session-ended');

  h.policy.decide = () => ({ action: 'continue' });
  h.policy.release();
  await h.engine.start();
  await ended(h);
  assert.deepEqual(outcomes(h), ['2 FOUND 12']);
  assert.equal(h.finished[0]?.attempt, 1);
});

test('stop while waiting for the person', async () => {
  const h = await harness({ captcha: { solve_timeout_s: 1_000_000 } });
  h.browser.script.boots = [captcha];
  await run(h, [inputRow(2, 'boots')]);
  await until(h.engine, (s) => s.phase === 'attention', 'the captcha');
  await h.engine.stop();
  assert.equal(h.engine.status().phase, 'stopped');
  assert.equal(h.engine.status().attention, null);
  assert.deepEqual(outcomes(h), []);
  assert.deepEqual(h.channel.sent, [{ type: 'ended', outcome: 'stopped' }]);
});

test('the session cap ends the session', async () => {
  const h = await harness();
  h.policy.hold();
  h.policy.current = { s: 'session-cap' };
  await run(h, [inputRow(2, 'boots')]);
  await ended(h);
  assert.equal(h.engine.status().phase, 'stopped');
  assert.equal(events(h, 'run-state').at(-1)?.reason, 'session-cap');
});

test('a crash and resume does not redo a finished row', async () => {
  const h = await harness();
  h.browser.script.first = [found];
  h.browser.script.second = [[{ hang: true }, found]];
  const rows = [inputRow(2, 'first'), inputRow(3, 'second')];
  await run(h, rows);
  await until(h.engine, () => loads(h).length === 2, 'the load that never ends');

  // The first engine is abandoned here. What survives is the journal.
  const resume = new Map(events(h, 'row-finished').map((e) => [rowKeyId(e.result.key), e.result]));
  const second = await harness();
  second.browser.script = h.browser.script;
  second.journal.events = h.journal.events;
  await run(second, rows, resume);
  await ended(second);

  assert.deepEqual(loads(second), ['second p1']);
  assert.deepEqual(outcomes(second), ['3 FOUND 2']);
  assert.equal(second.engine.status().counts.FOUND, 2);
  golden(second, 'crash-resume');
});

test('two tabs share the policy slots', async () => {
  const h = await harness({ concurrency: { tabs: 2 }, screenshot: { pages: 'none' } });
  const rows = [2, 3, 4, 5, 6].map((n) => inputRow(n, `k${n}`));
  await run(h, rows);
  await ended(h);

  assert.equal(h.finished.length, 5);
  assert.deepEqual([...new Set(h.browser.navigations.map((n) => n.tab))].sort(), ['tab1', 'tab2']);
  assert.equal(h.policy.grants.length, h.browser.navigations.length);
  assert.equal(h.policy.inputs.filter((i) => i.t === 'page-loaded').length, h.policy.grants.length);
  assert.equal(h.policy.inFlight, 0);
});

test('a captcha pauses the other tab until it is solved', async () => {
  const h = await harness({ concurrency: { tabs: 2 }, captcha: { solve_timeout_s: 1_000_000 } });
  h.policy.limit = 2;
  h.browser.script.a = [captcha];
  let person: (() => void) | undefined;
  h.bridge.onStart = (tab) => (person = () => solve(tab, found));
  await run(
    h,
    [2, 3, 4, 5].map((n) => inputRow(n, n === 2 ? 'a' : `k${n}`)),
  );
  await until(h.engine, () => person !== undefined, 'the captcha');
  await new Promise((resolve) => setTimeout(resolve, 20));
  const during = loads(h).length;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(loads(h).length, during, 'no new slot while waiting for the person');
  assert.ok(during < 7);
  person?.();
  await ended(h);
  assert.equal(h.finished.length, 4);
});

test('raising concurrency.tabs during a run adds a tab and is journalled', async () => {
  const h = await harness();
  h.policy.hold();
  await run(
    h,
    [2, 3, 4].map((n) => inputRow(n, `k${n}`)),
  );
  await until(h.engine, () => h.policy.waiting === 1, 'the first tab');
  h.config.update({ concurrency: { tabs: 2 } });
  await until(h.engine, () => h.policy.waiting === 2, 'the second tab');
  h.policy.release();
  await ended(h);
  assert.deepEqual(events(h, 'config-changed')[0]?.keys, ['concurrency.tabs']);
});

test('the canary runs at session start and every N rows, and its misses are reported', async () => {
  const h = await harness({ canary: { keyword: 'brand', every_rows: 2 } });
  h.browser.script.brand = [[found, missing]];
  await run(
    h,
    [2, 3, 4].map((n) => inputRow(n, `k${n}`)),
  );
  await ended(h);

  assert.deepEqual(
    loads(h).filter((l) => !l.endsWith('p2')),
    ['brand p1', 'k2 p1', 'k3 p1', 'brand p1', 'k4 p1'],
  );
  assert.deepEqual(
    events(h, 'canary').map((e) => [e.ok, e.rank]),
    [
      [true, 2],
      [false, null],
    ],
  );
  assert.equal(h.policy.grants.filter((g) => g === 'canary').length, 2);
  assert.deepEqual(
    events(h, 'page-loaded')
      .filter((e) => e.slot === 'canary')
      .map((e) => e.rowId),
    [null, null],
  );
  assert.equal(h.finished.length, 3, 'the canary is not a row');
});

test('a policy stop on the canary stops the run', async () => {
  const h = await harness({ canary: { keyword: 'brand' } });
  h.browser.script.brand = [missing];
  h.policy.decide = (input) =>
    input.t === 'canary' && !input.ok
      ? { action: 'stop-run', reason: 'canary', resumeNotBeforeMs: START }
      : { action: 'continue' };
  await run(h, [inputRow(2, 'k')]);
  await ended(h);
  assert.deepEqual(loads(h), ['brand p1']);
  assert.match(h.engine.status().message ?? '', /filtered/);
});

test('open-visible reopens a headed window, then loads the search again headless', async () => {
  const h = await harness({ captcha: { solve_timeout_s: 1_000_000 } });
  h.browser.script.boots = [[captcha, found]];
  h.bridge.onStart = () => h.channel.receive({ type: 'open-visible' });
  await run(h, [inputRow(2, 'boots')]);
  await until(h.engine, () => h.browser.tabs.length === 2, 'the visible window');
  assert.ok(h.browser.log.includes('headed https://www.google.com/sorry/index?x=1'));
  solve(h.browser.tabs[1]!, found);
  await ended(h);

  assert.deepEqual(loads(h), ['boots p1', 'boots p1']);
  assert.deepEqual(outcomes(h), ['2 FOUND 2']);
  assert.equal(h.browser.log.filter((l) => l === 'launch').length, 2);
});

test('closing the visible window carries on with a new headless browser', async () => {
  const h = await harness({ captcha: { solve_timeout_s: 1_000_000 } });
  h.browser.script.boots = [[captcha, found]];
  h.bridge.onStart = () => h.channel.receive({ type: 'open-visible' });
  await run(h, [inputRow(2, 'boots')]);
  await until(h.engine, () => h.browser.tabs.length === 2, 'the visible window');
  h.browser.disconnect();
  await ended(h);
  assert.deepEqual(outcomes(h), ['2 FOUND 2']);
});

test('a browser that disconnects pauses the run, and the row carries on in a new tab after resume', async () => {
  const h = await harness();
  h.browser.script.boots = [missing, found];
  h.policy.decide = (input) => {
    if (input.t === 'page-loaded' && h.policy.grants.length === 1) h.policy.hold();
    return { action: 'continue' };
  };
  await run(h, [inputRow(2, 'boots')]);
  await until(h.engine, () => h.policy.waiting === 1, 'the page-2 gap');
  h.browser.disconnect();
  await paused(h);
  assert.match(h.engine.status().message ?? '', /browser closed/);

  h.policy.decide = () => ({ action: 'continue' });
  h.policy.release();
  assert.deepEqual(await h.engine.resume(), { ok: true });
  await ended(h);
  assert.deepEqual(outcomes(h), ['2 FOUND 12']);
});

test('a disconnect during a page load leaves the row unfinished and searches it again', async () => {
  const h = await harness();
  h.browser.script.boots = [[{ disconnect: true }, found]];
  await run(h, [inputRow(2, 'boots')]);
  await until(h.engine, (s) => s.phase === 'paused' && s.counts.pending === 1, 'the row to be given back');
  assert.deepEqual(outcomes(h), []);

  await h.engine.resume();
  await ended(h);
  assert.deepEqual(loads(h), ['boots p1', 'boots p1']);
  assert.deepEqual(outcomes(h), ['2 FOUND 2']);
});

test('a policy that rejects the slot because it stopped the run stops it, without failing the row', async () => {
  const h = await harness();
  h.policy.acquireSlot = async () => {
    h.policy.current = { s: 'stopped', reason: 'storm', resumeNotBeforeMs: START + 1000 };
    throw new Error('stopped');
  };
  await run(h, [inputRow(2, 'boots')]);
  await ended(h);
  assert.equal(h.engine.status().phase, 'stopped');
  assert.deepEqual(outcomes(h), []);
});

test('a hard block that appears during the hand-off fails the row', async () => {
  const h = await harness({ retry: { auto_retry_at_end: false } });
  h.browser.script.boots = [captcha];
  h.bridge.onStart = (tab) => solve(tab, { kind: 'hard-block' });
  await run(h, [inputRow(2, 'boots')]);
  await until(h.engine, (s) => s.phase === 'paused' && s.counts.FAILED === 1, 'the pause');
  assert.deepEqual(outcomes(h), ['2 FAILED hard-block']);
  assert.ok(!h.policy.inputs.some((i) => i.t === 'captcha-solved'));
  await h.engine.stop();
});
