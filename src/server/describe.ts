// The log lines of the UI, made from what the engine reports.
import type { Config, EngineStatus, RowResult } from '../contracts/index.ts';
import { localTime } from '../engine/row.ts';

export type Level = Config['log']['level'];
export type Line = [Level, string];

export const LEVELS: Record<Level, number> = { debug: 0, info: 1, warn: 2 };

export function rowLine(result: RowResult): Line {
  const row = `row ${result.key.row} "${result.key.keyword}"`;
  switch (result.status) {
    case 'FOUND':
      return ['info', `${row} found at ${result.rank} (page ${result.match?.page ?? 1})`];
    case 'NOT_IN_TOP_20':
      return ['info', `${row} not in the top 20`];
    case 'SKIPPED':
      return ['info', `${row} skipped (${result.skip ?? 'excluded'})`];
    case 'FAILED':
      return ['warn', `${row} failed (${result.failure ?? 'internal-error'})`];
  }
}

const time = (ms: number): string => localTime(ms).slice(11);

/** What changed between two statuses that is worth a line. */
export function statusLines(before: EngineStatus, after: EngineStatus): Line[] {
  const lines: Line[] = [];
  if (after.phase !== before.phase) lines.push(['debug', `run is ${after.phase}`]);
  if (after.message && after.message !== before.message) {
    const level = ['paused', 'pausing', 'stopped', 'stopping', 'attention'].includes(after.phase) ? 'warn' : 'info';
    lines.push([level, after.message]);
  }
  const { policy } = after;
  if (JSON.stringify(policy) !== JSON.stringify(before.policy)) {
    if (policy.s === 'break') lines.push(['info', `break until ${time(policy.untilMs)}`]);
    else if (policy.s === 'cooldown')
      lines.push(['info', `cooling down after a captcha until ${time(policy.untilMs)}`]);
    else if (policy.s === 'outside-hours') lines.push(['info', `outside active hours until ${time(policy.untilMs)}`]);
    else if (policy.s === 'waiting-gap') lines.push(['debug', `next search at ${time(policy.untilMs)}`]);
  }
  return lines;
}
