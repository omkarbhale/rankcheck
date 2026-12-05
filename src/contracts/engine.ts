import type { AttentionReason } from './handoff.ts';
import type { PolicyState } from './policy.ts';
import type { InputRow, RowResult, RowStatus } from './rows.ts';

export type RunPhase = 'idle' | 'running' | 'pausing' | 'paused' | 'attention' | 'stopping' | 'stopped' | 'finished';

export interface EngineStatus {
  phase: RunPhase;
  policy: PolicyState;
  runId: string | null;
  counts: Record<RowStatus | 'pending' | 'in-progress', number>;
  current: { rowId: string; page: 1 | 2; step: string }[];
  attention: { reason: AttentionReason; sinceMs: number } | null;
  message: string | null; // human-readable banner text
}

export interface RunEngine {
  open(runFolder: string, rows: InputRow[], resume: Map<string, RowResult>): Promise<void>;
  start(): Promise<void>;
  pause(): Promise<void>;
  resume(): Promise<{ ok: boolean; reason?: string }>;
  stop(): Promise<void>;
  retryFailed(): Promise<number>;
  status(): EngineStatus;
  onStatus(l: (s: EngineStatus) => void): () => void;
  onRowFinished(l: (r: RowResult) => void): () => void;
}
