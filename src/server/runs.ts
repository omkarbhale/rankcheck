// The uploaded workbooks and the open run: what the routes under /api/workbook, /api/preview, /api/run and
// /api/rows work on. The engine itself is built by the caller (WP11), once per run folder.
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type {
  ColumnMap,
  ConfigStore,
  EngineStatus,
  HandoffChannel,
  InputRow,
  Journal,
  PreviewRequest,
  PreviewResponse,
  ResumeCandidate,
  RowResult,
  RowsResponse,
  RunEngine,
  RunRequest,
  RunResponse,
  StateResponse,
  WorkbookIO,
  WorkbookUploadResponse,
} from '../contracts/index.ts';
import { rowKeyId } from '../contracts/index.ts';
import { skipReason } from '../engine/row.ts';
import {
  carryOver,
  createRunFolder,
  findRunsByInputHash,
  foldJournal,
  type FoundRun,
  INPUT_DIR,
  listRuns,
  openJournal,
  writeRunInfo,
} from '../journal/index.ts';
import { estimateMs } from './estimate.ts';
import { HttpError } from './http.ts';

export interface EngineContext {
  runFolder: string;
  /** The journal of that folder. Use this instance for everything written to it. */
  journal: Journal;
  /** The UI side of the hand-off. */
  channel: HandoffChannel;
}

export interface OpenRun extends EngineContext {
  runId: string;
  fileName: string;
  sheet: string;
  columns: ColumnMap;
  rows: InputRow[];
  /** Every finished row so far, carried over and resumed ones included, by `rowKeyId`. */
  results: Map<string, RowResult>;
  engine: RunEngine;
}

export interface RunsOptions {
  config: ConfigStore;
  workbook: WorkbookIO;
  createEngine(context: EngineContext): RunEngine | Promise<RunEngine>;
  channel: HandoffChannel;
  appVersion: string;
  warn(text: string): void;
  /** Called for each new run, after `engine.open`. */
  opened(run: OpenRun): void;
}

interface Upload {
  bytes: Uint8Array;
  fileName: string;
  sha256: string;
  sheets: string[];
}

const KEPT_UPLOADS = 3;
const LISTED_RUNS = 3;
const PREVIEW_ROWS = 8;
const ACTIVE = new Set(['running', 'pausing', 'paused', 'attention', 'stopping']);

const EMPTY_STATUS: EngineStatus = {
  phase: 'idle',
  policy: { s: 'ready' },
  runId: null,
  counts: { FOUND: 0, NOT_IN_TOP_20: 0, FAILED: 0, SKIPPED: 0, pending: 0, 'in-progress': 0 },
  current: [],
  attention: null,
  message: null,
};

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The name alone, without anything that Windows refuses in a file name. */
export function safeFileName(name: string): string {
  const base = name.split(/[\\/]/).at(-1) ?? '';
  const safe = base.replace(/[<>:"|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/, '');
  return safe === '' ? 'workbook.xlsx' : safe.slice(-120);
}

function columnMap(value: unknown): ColumnMap {
  const map = (value ?? {}) as Record<string, unknown>;
  const letters = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z]{1,3}$/.test(v);
  const { keyword, url, ranking, headerRow } = map;
  if (!letters(keyword)) throw new HttpError(400, 'choose the keyword column (a column letter)');
  if (!letters(url)) throw new HttpError(400, 'choose the URL column (a column letter)');
  if (ranking !== null && !letters(ranking)) throw new HttpError(400, 'the ranking column must be a column letter');
  if (!Number.isSafeInteger(headerRow) || (headerRow as number) < 1) {
    throw new HttpError(400, 'the header row must be a row number');
  }
  return {
    keyword: keyword.toUpperCase(),
    url: url.toUpperCase(),
    ranking: ranking === null ? null : ranking.toUpperCase(),
    headerRow: headerRow as number,
  };
}

export class Runs {
  readonly #options: RunsOptions;
  readonly #uploads = new Map<string, Upload>();
  #run: OpenRun | null = null;
  #creating = false;

  constructor(options: RunsOptions) {
    this.#options = options;
  }

  get current(): OpenRun | null {
    return this.#run;
  }

  /** Another run is being opened, so the current one must not start. */
  get opening(): boolean {
    return this.#creating;
  }

  /** A run holds the search browser, so only live settings may change and no preflight may run. */
  get active(): boolean {
    return this.#run !== null && ACTIVE.has(this.#run.engine.status().phase);
  }

  status(): EngineStatus {
    return this.#run?.engine.status() ?? EMPTY_STATUS;
  }

  state(status = this.status()): StateResponse {
    const run = this.#run;
    return {
      ...status,
      run: run && { runId: run.runId, folder: run.runFolder, fileName: run.fileName, sheet: run.sheet },
    };
  }

  async upload(bytes: Uint8Array, fileName: string): Promise<WorkbookUploadResponse> {
    const name = safeFileName(fileName);
    let info;
    try {
      info = await this.#options.workbook.inspect(bytes, name, this.#options.config.get().input);
    } catch (error) {
      throw new HttpError(400, message(error));
    }
    const uploadId = randomUUID();
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    this.#uploads.set(uploadId, { bytes, fileName: name, sha256, sheets: info.sheets });
    for (const old of [...this.#uploads.keys()].slice(0, -KEPT_UPLOADS)) this.#uploads.delete(old);
    return { uploadId, info, resumeCandidates: await this.#candidates(bytes, name, sha256) };
  }

  async preview(request: PreviewRequest): Promise<PreviewResponse> {
    const upload = this.#upload(request.uploadId, request.sheet);
    const columns = columnMap(request.columns);
    const cfg = this.#options.config.get();
    const rows = await this.#readRows(upload.bytes, request.sheet, columns);
    // One row higher, so that the header row itself comes back, for the person to check the columns by name.
    const withHeader = await this.#readRows(upload.bytes, request.sheet, {
      ...columns,
      headerRow: columns.headerRow - 1,
    });
    const header = withHeader.find((row) => row.key.row === columns.headerRow);
    const domains = new Map<string, number>();
    for (const { key } of rows) if (key.domain) domains.set(key.domain, (domains.get(key.domain) ?? 0) + 1);
    const toSearch = rows.filter((row) => !skipReason(row, cfg)).length;
    return {
      headers: {
        keyword: header?.key.keyword ?? '',
        url: header?.url ?? '',
        ranking: String(header?.existingRanking ?? ''),
      },
      rows: rows.slice(0, PREVIEW_ROWS),
      total: rows.length,
      toSearch,
      domains: [...domains].sort((a, b) => b[1] - a[1]).map(([domain, count]) => ({ domain, rows: count })),
      estimateMs: estimateMs(toSearch, cfg.pacing),
    };
  }

  async create(request: RunRequest): Promise<RunResponse> {
    if (this.#creating || this.active) throw new HttpError(409, 'stop the current run first');
    if (!['new', 'resume', 'carry-over'].includes(request.mode)) throw new HttpError(400, 'unknown run mode');
    this.#creating = true;
    try {
      const upload = this.#upload(request.uploadId, request.sheet);
      const run = request.mode === 'resume' ? await this.#resumed(upload, request) : await this.#fresh(upload, request);
      const engine = await this.#options.createEngine({
        runFolder: run.runFolder,
        journal: run.journal,
        channel: run.channel,
      });
      await engine.open(run.runFolder, run.rows, new Map(run.results));
      const open: OpenRun = { ...run, engine };
      this.#run = open;
      this.#options.opened(open);
      const cfg = this.#options.config.get();
      const pending = open.rows.filter((row) => !open.results.has(rowKeyId(row.key)) && !skipReason(row, cfg));
      return { runId: open.runId, total: open.rows.length, estimateMs: estimateMs(pending.length, cfg.pacing) };
    } finally {
      this.#creating = false;
    }
  }

  /** The rows of the open run in sheet order. `status` is a row status, 'pending' or 'in-progress'. */
  rows(status: string | null, offset: number, limit: number): RowsResponse {
    const run = this.#run;
    if (!run) return { total: 0, rows: [] };
    let rows = run.rows;
    if (status) {
      const inProgress = new Set(run.engine.status().current.map((current) => current.rowId));
      rows = rows.filter((row) => {
        const id = rowKeyId(row.key);
        const state = inProgress.has(id) ? 'in-progress' : (run.results.get(id)?.status ?? 'pending');
        return state === status;
      });
    }
    return {
      total: rows.length,
      rows: rows
        .slice(offset, offset + limit)
        .map((row) => ({ ...row, result: run.results.get(rowKeyId(row.key)) ?? null })),
    };
  }

  #upload(uploadId: unknown, sheet: unknown): Upload {
    const upload = this.#uploads.get(String(uploadId));
    if (!upload) throw new HttpError(404, 'that upload is gone: load the workbook again');
    if (!upload.sheets.includes(String(sheet))) throw new HttpError(400, `the workbook has no sheet "${sheet}"`);
    return upload;
  }

  async #readRows(bytes: Uint8Array, sheet: string, columns: ColumnMap): Promise<InputRow[]> {
    try {
      return await this.#options.workbook.readRows(bytes, sheet, columns, this.#options.config.get().input);
    } catch (error) {
      throw new HttpError(400, message(error));
    }
  }

  /** A new folder, with the previous results copied in for 'carry-over'. */
  async #fresh(upload: Upload, request: RunRequest): Promise<Omit<OpenRun, 'engine'>> {
    const columns = columnMap(request.columns);
    const { sheet } = request;
    const cfg = this.#options.config.get();
    const rows = await this.#readRows(upload.bytes, sheet, columns);
    if (rows.length === 0) throw new HttpError(400, `sheet "${sheet}" has no rows with these columns`);
    const previous = request.mode === 'carry-over' ? await this.#find(request.runId, cfg.output.dir) : null;
    const results = previous ? carryOver(foldJournal(await this.#events(previous.folder)), rows) : new Map();

    const { runId, folder } = await createRunFolder(cfg.output.dir, upload.fileName);
    await writeFile(path.join(folder, INPUT_DIR, upload.fileName), upload.bytes);
    const input = { fileName: upload.fileName, sha256: upload.sha256, sheet };
    const createdAt = new Date().toISOString();
    const { appVersion } = this.#options;
    await writeRunInfo(folder, { runId, createdAt, input, columns, appVersion, config: cfg });
    const journal = this.#journal(folder);
    await journal.append({ at: createdAt, t: 'run-created', runId, input, columns, appVersion });
    // Carried results go into this run's journal, which is the only record a later resume reads.
    for (const result of results.values()) {
      if (previous) await this.#copyScreenshots(previous.folder, folder, result);
      await journal.append({ at: createdAt, t: 'row-finished', result });
    }
    const { fileName } = upload;
    const { channel } = this.#options;
    return { runId, runFolder: folder, fileName, sheet, columns, rows, results, journal, channel };
  }

  /** The same folder, with the sheet and columns it was created with. */
  async #resumed(upload: Upload, request: RunRequest): Promise<Omit<OpenRun, 'engine'>> {
    const found = await this.#find(request.runId, this.#options.config.get().output.dir);
    if (found.info.input.sha256 !== upload.sha256) {
      throw new HttpError(400, 'that run was made from a different workbook: carry its results over instead');
    }
    const { sheet } = found.info.input;
    const { columns } = found.info;
    const rows = await this.#readRows(upload.bytes, sheet, columns);
    const journal = this.#journal(found.folder);
    const events = [];
    for await (const event of journal.readAll()) events.push(event);
    const results = foldJournal(events).latest;
    const { folder: runFolder, info } = found;
    const { fileName } = upload;
    const { channel } = this.#options;
    return { runId: info.runId, runFolder, fileName, sheet, columns, rows, results, journal, channel };
  }

  async #find(runId: unknown, outputDir: string): Promise<FoundRun> {
    const found = (await listRuns(outputDir, this.#options.warn)).find((run) => run.info.runId === runId);
    if (!found) throw new HttpError(404, `there is no earlier run "${runId}"`);
    return found;
  }

  #journal(folder: string): Journal {
    // The open run's own instance, so that appends to one file never interleave.
    if (this.#run?.runFolder === folder) return this.#run.journal;
    return openJournal(folder, { onWarning: this.#options.warn });
  }

  async #events(folder: string) {
    const events = [];
    for await (const event of this.#journal(folder).readAll()) events.push(event);
    return events;
  }

  async #copyScreenshots(from: string, to: string, result: RowResult): Promise<void> {
    for (const page of result.pages) {
      if (!page.screenshot) continue;
      const target = path.join(to, page.screenshot);
      // The journal is data: a path that leaves the run folder is not followed.
      if (path.relative(to, target).startsWith('..')) continue;
      try {
        await mkdir(path.dirname(target), { recursive: true });
        await copyFile(path.join(from, page.screenshot), target);
      } catch (error) {
        this.#options.warn(`could not copy ${page.screenshot}: ${message(error)}`);
      }
    }
  }

  /** Earlier runs of this workbook (same bytes), and of an edited one (same name). Newest first. */
  async #candidates(bytes: Uint8Array, fileName: string, sha256: string): Promise<ResumeCandidate[]> {
    const dir = this.#options.config.get().output.dir;
    const { warn } = this.#options;
    let same: FoundRun[];
    let edited: FoundRun[];
    try {
      same = await findRunsByInputHash(dir, sha256, warn);
      edited = (await listRuns(dir, warn)).filter(
        (run) => run.info.input.fileName === fileName && run.info.input.sha256 !== sha256,
      );
    } catch (error) {
      warn(`could not look for earlier runs: ${message(error)}`);
      return [];
    }
    const candidates: ResumeCandidate[] = [];
    for (const [runs, sameInput] of [
      [same, true],
      [edited, false],
    ] as const) {
      for (const { folder, info } of runs.slice(0, LISTED_RUNS)) {
        try {
          const input = sameInput
            ? bytes
            : await readFile(path.join(folder, INPUT_DIR, safeFileName(info.input.fileName)));
          const rows = await this.#readRows(input, info.input.sheet, info.columns);
          const finished = foldJournal(await this.#events(folder)).latest.size;
          const { runId, createdAt } = info;
          const sheet = info.input.sheet;
          candidates.push({ runId, folder, finished, total: rows.length, createdAt, sheet, sameInput });
        } catch (error) {
          warn(`skipping the earlier run ${folder}: ${message(error)}`);
        }
      }
    }
    return candidates;
  }
}
