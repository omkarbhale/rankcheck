// Bodies and messages of the local server API. The routes are listed in docs/interfaces.md.
import type { PreflightCheck } from './browser.ts';
import type { Config, DeepPartial } from './config.ts';
import type { EngineStatus } from './engine.ts';
import type { HandoffClientMsg, HandoffServerMsg } from './handoff.ts';
import type { ComputeMetrics } from './metrics.ts';
import type { InputRow, RowResult } from './rows.ts';
import type { SetupInfo, SetupResult } from './setup.ts';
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
  sheet: string;
  /** True: the same workbook bytes, so 'resume'. False: an edited workbook of the same name, so 'carry-over'. */
  sameInput: boolean;
}

/** `POST /api/workbook` */
export interface WorkbookUploadResponse {
  uploadId: string;
  info: WorkbookInfo;
  resumeCandidates: ResumeCandidate[];
}

/** `GET /api/workbook/guide`: what a workbook must contain, from the detection rules and the settings in force. */
export interface WorkbookGuide {
  headerRow: number;
  /** Per column: the header names accepted (case-insensitive, best first) and the setting that overrides them, if any. */
  columns: { field: 'keyword' | 'url' | 'ranking'; names: string[]; configured: string }[];
  /** `input.sheet`; empty means the first sheet is preselected and the person can pick another. */
  sheet: string;
  /** `input.skip_rows_with_ranking` */
  skipRowsWithRanking: boolean;
  /** The header of the ranking column that is added when the sheet has none. */
  newRankingHeader: string;
  /** The file name of `GET /api/workbook/template`. */
  templateName: string;
}

/** `POST /api/preview` request */
export interface PreviewRequest {
  uploadId: string;
  sheet: string;
  columns: ColumnMap;
}

/** `POST /api/preview` response: what a run with this mapping would work on. */
export interface PreviewResponse {
  headers: { keyword: string; url: string; ranking: string };
  rows: InputRow[]; // the first few
  total: number;
  toSearch: number; // total minus the rows that would be SKIPPED
  domains: { domain: string; rows: number }[]; // most common first
  estimateMs: number;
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

/** One setting, as `GET /api/config/schema` describes it. */
export interface SettingInfo {
  section: string;
  key: string;
  type:
    | 'string'
    | 'path'
    | 'boolean'
    | 'integer'
    | 'number'
    | 'enum'
    | 'enum-list'
    | 'string-list'
    | 'path-list'
    | 'string-table';
  default: unknown;
  description: string;
  live: boolean;
  min?: number;
  max?: number;
  values?: string[];
}

/** `GET /api/config/schema` */
export interface ConfigSchemaResponse {
  settings: SettingInfo[]; // in file order
  warnings: string[]; // e.g. unknown keys in config.toml
}

/** `GET /api/preflight` */
export type PreflightResponse = PreflightCheck[];

/** `GET /api/setup` */
export type SetupResponse = SetupInfo & {
  /** The consent page is waiting for the person right now. */
  consentWaiting: boolean;
};

/** `POST /api/setup/extension-folder` request */
export interface SetupFolderRequest {
  folder: string;
}

/** `WS /ws`, topic 'setup': how the consent step started by `POST /api/setup/consent` is going. */
export type SetupEvent = { state: 'waiting' } | ({ state: 'ended' } & SetupResult);

/** `WS /ws`, server to client */
export type WsServerMsg =
  | { topic: 'status'; data: EngineStatus }
  | { topic: 'row'; data: RowResult }
  | { topic: 'log'; data: { at: string; level: Config['log']['level']; text: string } }
  | { topic: 'handoff'; data: HandoffServerMsg }
  | { topic: 'setup'; data: SetupEvent };

/** `WS /ws`, client to server */
export type WsClientMsg = { topic: 'handoff'; data: HandoffClientMsg };

/** Body of every 4xx and 5xx response except `PUT /api/config`'s `{ errors }`. */
export interface ErrorResponse {
  error: string;
}
