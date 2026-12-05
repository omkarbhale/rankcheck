import type { Config } from './config.ts';
import type { RowStatus } from './rows.ts';
import type { SerpKind } from './serp.ts';

export interface Clock {
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

export interface Rng {
  next(): number; // [0,1)
}

export type SlotKind = 'page1' | 'page2' | 'canary';
export type PolicyInput =
  | { t: 'page-loaded'; kind: SerpKind; at: number }
  | { t: 'captcha-solved'; at: number; waitedMs: number }
  | { t: 'captcha-timeout'; at: number }
  | { t: 'canary'; ok: boolean; at: number }
  | { t: 'row-finished'; status: RowStatus; at: number };

export type PolicyState =
  | { s: 'ready' }
  | { s: 'waiting-gap'; untilMs: number }
  | { s: 'break'; untilMs: number }
  | { s: 'cooldown'; untilMs: number; reason: 'captcha' }
  | { s: 'outside-hours'; untilMs: number }
  | { s: 'session-cap' }
  | { s: 'stopped'; reason: 'storm' | 'hard-block' | 'canary'; resumeNotBeforeMs: number };

export interface Policy {
  acquireSlot(kind: SlotKind, signal: AbortSignal): Promise<void>; // resolves when a page load may start
  report(input: PolicyInput): PolicyDecision;
  state(): PolicyState;
  canResume(nowMs: number): { ok: true } | { ok: false; untilMs: number; reason: string };
  reconfigure(cfg: Config): void; // live keys
  startSession(): void; // a new run session: resets per-session counts and drops an expired stop
}

export type PolicyDecision =
  | { action: 'continue' }
  | { action: 'pause-all'; reason: string }
  | { action: 'stop-run'; reason: 'storm' | 'hard-block' | 'canary'; resumeNotBeforeMs: number };
