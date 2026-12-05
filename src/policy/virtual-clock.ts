// Simulated time for the estimate script and the tests.
import type { Clock, Rng } from '../contracts/index.ts';

/** Sleeping costs no real time: the clock jumps to the end of the sleep. For one sleeper at a time. */
export class VirtualClock implements Clock {
  time: number;
  constructor(start: number) {
    this.time = start;
  }
  now(): number {
    return this.time;
  }
  async sleep(ms: number, signal?: AbortSignal): Promise<void> {
    await Promise.resolve();
    signal?.throwIfAborted();
    this.time += ms;
  }
}

/** A small repeatable generator (mulberry32). */
export function seededRng(seed: number): Rng {
  let state = seed >>> 0;
  return {
    next() {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    },
  };
}
