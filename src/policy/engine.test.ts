// The real policy under the run engine, whose other collaborators are the engine's fakes.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createEngine } from '../engine/engine.ts';
import { harness, inputRow, until } from '../engine/testing.ts';
import { createPolicy } from './policy.ts';
import { seededRng, VirtualClock } from './virtual-clock.ts';

test('a run stopped by max_searches_per_session carries on with the same policy', async () => {
  const h = await harness({ pacing: { max_searches_per_session: 4 } });
  const clock = new VirtualClock(h.clock.time);
  const policy = createPolicy({ config: h.config.get(), clock, rng: seededRng(1) });
  const engine = createEngine({ ...h, policy, clock });
  const ended = () => until(engine, (s) => s.phase === 'stopped' || s.phase === 'finished', 'the end');

  // Not found, so every row takes two loads.
  await engine.open(
    h.runFolder,
    [2, 3, 4].map((n) => inputRow(n, `k${n}`)),
    new Map(),
  );
  await engine.start();
  assert.equal((await ended()).phase, 'stopped');
  assert.equal(h.browser.navigations.length, 4);
  assert.equal(engine.status().counts.NOT_IN_TOP_20, 2);
  assert.equal(engine.status().policy.s, 'session-cap');
  assert.match(engine.status().message ?? '', /session search limit/);

  assert.deepEqual(await engine.resume(), { ok: true });
  assert.equal((await ended()).phase, 'finished');
  assert.equal(h.browser.navigations.length, 6);
  assert.equal(engine.status().counts.NOT_IN_TOP_20, 3);
});
