// How long a run takes at the default settings: `node src/policy/simulate.ts [rows] [page2Rate] [seed]`.
// Without a seed every random draw is the average one, which gives the expected time; with one, one random run.
// It drives the real policy on simulated time, with the defaults from docs/config.md, one tab and no captchas.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'smol-toml';
import type { Rng, SlotKind } from '../contracts/index.ts';
import { createPolicy, type PolicyConfig } from './policy.ts';
import { seededRng, VirtualClock } from './virtual-clock.ts';

/** The design's figure for loading one results page and taking its screenshot. */
const LOAD_MS = 4000;

export function documentedDefaults(): PolicyConfig {
  const doc = readFileSync(new URL('../../docs/config.md', import.meta.url), 'utf8');
  const toml = /```toml\r?\n([\s\S]*?)```/.exec(doc)?.[1];
  if (!toml) throw new Error('docs/config.md has no TOML block');
  return parse(toml) as unknown as PolicyConfig;
}

export interface Estimate {
  hours: number;
  pageLoads: number;
  breaks: number;
  breakHours: number;
}

const averageDraws: Rng = { next: () => 0.5 };

export async function simulate(rows: number, page2Rate: number, seed?: number): Promise<Estimate> {
  const clock = new VirtualClock(0);
  const policy = createPolicy({
    config: documentedDefaults(),
    clock,
    rng: seed === undefined ? averageDraws : seededRng(seed),
  });
  const signal = new AbortController().signal;
  let pageLoads = 0;
  let breaks = 0;
  let breakMs = 0;
  const load = async (kind: SlotKind): Promise<void> => {
    const granted = policy.acquireSlot(kind, signal);
    const wait = policy.state();
    if (wait.s === 'break') {
      breaks++;
      breakMs += wait.untilMs - clock.time;
    }
    await granted;
    clock.time += LOAD_MS;
    policy.report({ t: 'page-loaded', kind: 'results', at: clock.time });
    pageLoads++;
  };
  let page2Due = 0;
  for (let row = 0; row < rows; row++) {
    await load('page1');
    page2Due += page2Rate;
    if (page2Due >= 1) {
      page2Due--;
      await load('page2');
    }
  }
  return { hours: clock.time / 3_600_000, pageLoads, breaks, breakHours: breakMs / 3_600_000 };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [rows = 800, page2Rate = 0.5, seed] = process.argv.slice(2).map(Number);
  const estimate = await simulate(rows, page2Rate, seed);
  console.log(`${rows} rows, page 2 for ${Math.round(page2Rate * 100)}% of them, ${LOAD_MS / 1000} s per page`);
  console.log(`page loads:      ${estimate.pageLoads}`);
  console.log(`breaks:          ${estimate.breaks} (${estimate.breakHours.toFixed(1)} h, including their gaps)`);
  console.log(`estimated hours: ${estimate.hours.toFixed(1)}`);
}
