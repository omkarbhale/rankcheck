// The duration shown before a run starts (docs/design.md, "Estimated duration"): average gaps and breaks from the
// settings, an assumed 4 s per load and screenshot, and page 2 for half of the rows. Captchas are not counted, and
// more tabs do not shorten it, because all tabs share the gap.
import type { Config } from '../contracts/index.ts';

const LOAD_S = 4;
const PAGE2_RATE = 0.5;

export function estimateMs(rows: number, pacing: Config['pacing']): number {
  const mean = (a: number, b: number): number => (a + b) / 2;
  const page1 = mean(pacing.min_gap_s, pacing.max_gap_s) + LOAD_S;
  const page2 = mean(pacing.page2_min_gap_s, pacing.page2_max_gap_s) + LOAD_S;
  const loads = rows * (1 + PAGE2_RATE);
  const breaks = Math.floor(loads / mean(pacing.break_every_min, pacing.break_every_max));
  const seconds = rows * (page1 + PAGE2_RATE * page2) + breaks * mean(pacing.break_min_s, pacing.break_max_s);
  return Math.round(seconds * 1000);
}
