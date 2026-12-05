// The pure helpers of the window.
import assert from 'node:assert/strict';
import test from 'node:test';
// @ts-expect-error: the UI is plain JavaScript without type declarations
import { actions, banner, duration, percent, rowKeyId as uiRowKeyId } from '../../ui/format.js';
import type { EngineStatus, PolicyState, RunPhase } from '../contracts/index.ts';
import { rowKeyId } from '../contracts/index.ts';

const NOW = new Date(2026, 11, 5, 14, 0, 0).getTime();

const status = (phase: RunPhase, patch: Partial<EngineStatus> = {}): EngineStatus => ({
  phase,
  policy: { s: 'ready' },
  runId: 'run',
  counts: { FOUND: 0, NOT_IN_TOP_20: 0, FAILED: 0, SKIPPED: 0, pending: 2, 'in-progress': 0 },
  current: [],
  attention: null,
  message: null,
  ...patch,
});

test('the UI builds the same row id as the contracts', () => {
  for (const domain of ['example.com', null]) {
    const key = { sheet: 'Sheet 1', row: 7, keyword: 'shoes', domain };
    assert.equal(uiRowKeyId(key), rowKeyId(key));
  }
});

test('the banner says what the run is doing', () => {
  const running = (policy: PolicyState) => banner(status('running', { policy }), true, NOW).text;
  const until = NOW + 32 * 60_000;
  assert.equal(running({ s: 'waiting-gap', untilMs: NOW + 16_400 }), 'Running · next search in 17 s');
  assert.equal(running({ s: 'break', untilMs: until }), 'Break until 14:32');
  assert.equal(running({ s: 'cooldown', untilMs: until, reason: 'captcha' }), 'Cooling down until 14:32');
  assert.equal(running({ s: 'outside-hours', untilMs: until }), 'Outside active hours, waiting until 14:32');
  assert.equal(running({ s: 'break', untilMs: NOW - 1 }), 'Running');
  // A notice is not hidden by what the run is waiting for.
  const locked = status('running', { policy: { s: 'break', untilMs: until }, message: 'Close the workbook' });
  assert.deepEqual(banner(locked, true, NOW), { tone: 'warn', text: 'Close the workbook · Break until 14:32' });
  assert.equal(banner(status('paused', { message: 'Paused by you' }), true, NOW).text, 'Paused by you');
  const waiting = status('attention', { attention: { reason: 'captcha', sinceMs: NOW } });
  assert.deepEqual(banner(waiting, true, NOW), { tone: 'warn', text: 'Waiting for you (captcha)' });
  const storm = status('stopped', {
    policy: { s: 'stopped', reason: 'storm', resumeNotBeforeMs: until },
    message: 'Stopped: captcha storm',
  });
  assert.deepEqual(banner(storm, true, NOW), { tone: 'bad', text: 'Stopped: captcha storm' });
  assert.equal(banner(status('finished'), true, NOW).text, 'Finished');
  assert.equal(banner(status('idle'), false, NOW).text, 'Load a workbook to begin');
  assert.equal(banner(status('idle'), true, NOW).text, 'Ready to start');
});

test('only the controls that apply are offered', () => {
  const offered = (s: EngineStatus, hasRun = true) =>
    Object.entries(actions(s, hasRun) as Record<string, boolean>)
      .filter(([, on]) => on)
      .map(([name]) => name);
  assert.deepEqual(offered(status('idle')), ['start', 'openFolder', 'newSheet']);
  assert.deepEqual(offered(status('idle'), false), ['newSheet']);
  assert.deepEqual(offered(status('running')), ['pause', 'stop', 'openFolder']);
  assert.deepEqual(offered(status('paused')), ['resume', 'stop', 'openFolder']);
  assert.deepEqual(offered(status('stopping')), ['openFolder']);
  const failed = { FOUND: 1, NOT_IN_TOP_20: 0, FAILED: 1, SKIPPED: 0, pending: 0, 'in-progress': 0 };
  assert.deepEqual(offered(status('finished', { counts: failed })), ['retry', 'openFolder', 'newSheet']);
});

test('durations and shares are written for people', () => {
  assert.equal(duration(null), '–');
  assert.equal(duration(17_000), '17 s');
  assert.equal(duration(192_000), '3 min 12 s');
  assert.equal(duration(25 * 60_000), '25 min');
  assert.equal(duration(5 * 3_600_000 + 40 * 60_000), '5 h 40 min');
  assert.equal(percent(0.692), '69.2%');
  assert.equal(percent(null), '–');
});
