// Bodies and messages of the local server API. The routes are listed in docs/interfaces.md.
import type { PreflightCheck } from './browser.ts';
import type { Config, DeepPartial } from './config.ts';
import type { EngineStatus } from './engine.ts';
import type { HandoffClientMsg, HandoffServerMsg } from './handoff.ts';
import type { ComputeMetrics } from './metrics.ts';
import type { InputRow, RowResult } from './rows.ts';
import type { ColumnMap, WorkbookInfo } from './workbook.ts';

/** `GET /api/state` */
export type StateResponse = EngineStatus & {
  run: { runId: string; folder: string; fileName: string; sheet: string } | null;
};

export interface ResumeCandidate {
  runId: string;
  folder: string;
  finished: number;
  total: number;
  createdAt: string;
}

/** `POST /api/workbook` */
export interface WorkbookUploadResponse {
  uploadId: string;
  info: WorkbookInfo;
  resumeCandidates: ResumeCandidate[];
}

/** `POST /api/run` request */
export interface RunRequest {
  uploadId: string;
  sheet: string;
  columns: ColumnMap;
  mode: 'new' | 'resume' | 'carry-over';
  runId?: string;
}

/** `POST /api/run` response */
export interface RunResponse {
  runId: string;
  total: number;
  estimateMs: number;
}

/** `POST /api/run/start`, `/pause`, `/resume`, `/stop`, `/retry-failed` */
export interface ActionResponse {
  ok: boolean;
  reason?: string;
}

/** `GET /api/rows` */
export interface RowsResponse {
  total: number;
  rows: (InputRow & { result: RowResult | null })[];
}

/** `GET /api/metrics` */
export type MetricsResponse = ReturnType<ComputeMetrics>;

/** `GET /api/history` */
export type HistoryResponse = Record<string, string>[];

/** `PUT /api/config` request */
export type ConfigPatchRequest = DeepPartial<Config>;

/** `GET /api/config`, `PUT /api/config` */
export type ConfigResponse = Config | { errors: Record<string, string> };

/** `GET /api/preflight` */
export type PreflightResponse = PreflightCheck[];

/** `WS /ws`, server to client */
export type WsServerMsg =
  | { topic: 'status'; data: EngineStatus }
  | { topic: 'row'; data: RowResult }
  | { topic: 'log'; data: { at: string; level: Config['log']['level']; text: string } }
  | { topic: 'handoff'; data: HandoffServerMsg };

/** `WS /ws`, client to server */
export type WsClientMsg = { topic: 'handoff'; data: HandoffClientMsg };
