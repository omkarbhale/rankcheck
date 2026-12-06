// The local server of the app window: HTTP and one WebSocket on 127.0.0.1. Every request must name this server in
// its Host header (against DNS rebinding) and, except for the static UI files, carry the session token.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { FIELDS } from '../config/schema.ts';
import type {
  ActionResponse,
  ComputeMetrics,
  ConfigSchemaResponse,
  ConfigStore,
  EngineStatus,
  HandoffChannel,
  Preflight,
  PreflightCheck,
  PreviewRequest,
  RunEngine,
  RunRequest,
  SetupActions,
  SetupFolderRequest,
  SetupResponse,
  SetupResult,
  WorkbookIO,
} from '../contracts/index.ts';
import { ConfigError, rowKeyId } from '../contracts/index.ts';
import { SCREENSHOT_DIR } from '../journal/index.ts';
import { type Level, LEVELS, rowLine, statusLines } from './describe.ts';
import { readHistory } from './history.ts';
import { HttpError, readBody, readJson, sameToken, send, SECURITY_HEADERS, sendJson } from './http.ts';
import { Hub, type LogEntry } from './hub.ts';
import { type EngineContext, type OpenRun, Runs } from './runs.ts';
import { buildTemplate, workbookGuide } from '../workbook/template.ts';

export interface ServerOptions {
  /** `warnings`, when the store has them, are shown on the Settings screen. */
  config: ConfigStore & { warnings?: readonly string[] };
  workbook: WorkbookIO;
  /** Builds the engine of a run. Its `onStatus` and `onRowFinished` feed the window. */
  createEngine(context: EngineContext): RunEngine | Promise<RunEngine>;
  computeMetrics: ComputeMetrics;
  preflight: Preflight;
  /** The Setup check's actions. Without them the `/api/setup` routes answer 404. */
  setup?: SetupActions;
  /** Folder holding history.csv, `%LOCALAPPDATA%\rankcheck`. */
  historyDir: string;
  appVersion: string;
  /** Folder of the static UI files. Default: the repository's `ui`. */
  uiDir?: string;
  port?: number; // default 0: a free one
  token?: string;
  /** Brings the app window forward, reopening it if needed. Called on attention and by `POST /api/focus`. */
  focusWindow?(): Promise<void>;
  /** Called after `POST /api/quit` has stopped the run: close everything and exit. */
  onQuit?(): void | Promise<void>;
  /** Default: Explorer on Windows. */
  openFolder?(folder: string): Promise<void>;
  /** Every log line at or above `log.level`, e.g. for rankcheck.log. */
  onLog?(entry: LogEntry): void;
}

export interface RankcheckServer {
  readonly port: number;
  readonly token: string;
  /** The page for the app window, with the token in the fragment. */
  readonly url: string;
  readonly channel: HandoffChannel;
  log(level: Level, text: string): void;
  /** A text that replaces the engine's banner message until cleared with null, e.g. "Close the workbook in Excel". */
  setNotice(text: string | null): void;
  currentRun(): OpenRun | null;
  onRunOpened(listener: (run: OpenRun) => void): () => void;
  close(): Promise<void>;
}

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const UPLOAD_LIMIT = 50e6;
const MAX_ROWS_PER_REQUEST = 5000;

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
};

const SETTINGS: ConfigSchemaResponse['settings'] = FIELDS.map(([section, key, , field]) => ({
  section,
  key,
  type: field.type,
  default: field.default,
  description: field.description,
  live: field.live,
  ...(field.min !== undefined && { min: field.min }),
  ...(field.max !== undefined && { max: field.max }),
  ...(field.values && { values: [...field.values] }),
}));

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export const fileManager = (platform: NodeJS.Platform): string =>
  platform === 'win32' ? 'explorer.exe' : platform === 'darwin' ? 'open' : 'xdg-open';

/** Opens a folder in the file manager. Explorer's exit code is 1 even when it works, so only a failed start counts. */
export function openInExplorer(folder: string, command: string = fileManager(process.platform)): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [path.resolve(folder)], { detached: true, stdio: 'ignore' });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

export async function startServer(options: ServerOptions): Promise<RankcheckServer> {
  const { config } = options;
  const token = options.token ?? randomBytes(32).toString('base64url');
  const uiDir = path.resolve(options.uiDir ?? fileURLToPath(new URL('../../ui', import.meta.url)));
  const hub = new Hub();
  const runOpenedListeners = new Set<(run: OpenRun) => void>();
  let unsubscribe: (() => void)[] = [];
  let notice: string | null = null;
  let preflight: Promise<PreflightCheck[]> | null = null;
  // A setup action holds the worker profile or the extension folder, so a run and the setup check wait for it.
  let setupStep: Promise<unknown> | null = null;
  let consent: { abort: AbortController; waiting: boolean } | null = null;
  let port = 0;

  const log = (level: Level, text: string): void => {
    if (LEVELS[level] < LEVELS[config.get().log.level]) return;
    const entry = { at: new Date().toISOString(), level, text };
    hub.log(entry);
    options.onLog?.(entry);
  };

  const focus = async (): Promise<ActionResponse> => {
    if (!options.focusWindow) return { ok: false, reason: 'this instance has no app window' };
    try {
      await options.focusWindow();
      return { ok: true };
    } catch (error) {
      log('warn', `the window could not be brought forward: ${message(error)}`);
      return { ok: false, reason: message(error) };
    }
  };

  // A notice does not hide why a run is paused or stopped.
  const shown = (status: EngineStatus): EngineStatus => {
    if (notice === null) return status;
    const keep = status.message !== null && status.phase !== 'finished';
    return { ...status, message: keep ? `${status.message} · ${notice}` : notice };
  };
  const publishStatus = (status = runs.status()): void => hub.broadcast({ topic: 'status', data: shown(status) });

  const watch = (run: OpenRun): void => {
    for (const off of unsubscribe) off();
    notice = null;
    let last = run.engine.status();
    unsubscribe = [
      run.engine.onStatus((status) => {
        for (const [level, text] of statusLines(last, status)) log(level, text);
        if (status.attention && !last.attention) void focus();
        last = status;
        publishStatus(status);
      }),
      run.engine.onRowFinished((result) => {
        run.results.set(rowKeyId(result.key), result);
        log(...rowLine(result));
        hub.broadcast({ topic: 'row', data: result });
      }),
    ];
    log('info', `${run.fileName} · ${run.sheet}: ${run.rows.length} rows, ${run.results.size} already done`);
    publishStatus(last);
    for (const listener of runOpenedListeners) listener(run);
  };

  const runs = new Runs({
    config,
    workbook: options.workbook,
    createEngine: options.createEngine,
    channel: hub.channel,
    appVersion: options.appVersion,
    warn: (text) => log('warn', text),
    opened: watch,
  });

  const runPreflight = async (): Promise<PreflightCheck[]> => {
    if (preflight) return preflight;
    if (runs.active) throw new HttpError(409, 'the setup check cannot run while a run is active: stop the run first');
    if (setupStep) throw new HttpError(409, 'finish the setup step in progress first');
    preflight = options.preflight(config.get()).finally(() => (preflight = null));
    return preflight;
  };

  const setupActions = (): SetupActions => {
    if (!options.setup) throw new HttpError(404, 'this instance has no setup actions');
    return options.setup;
  };

  const setupFree = (): void => {
    if (runs.active || runs.opening) throw new HttpError(409, 'stop the run first');
    if (preflight) throw new HttpError(409, 'wait for the setup check to finish');
    if (setupStep) throw new HttpError(409, 'another setup step is still running');
  };

  const logged = (result: SetupResult): SetupResult => {
    log(result.ok ? 'info' : 'warn', result.message);
    return result;
  };

  const failedStep = (error: unknown): SetupResult => ({ ok: false, message: message(error) });

  const setupAction = async (work: () => Promise<SetupResult>): Promise<SetupResult> => {
    setupFree();
    const step = work().catch(failedStep);
    setupStep = step;
    try {
      return logged(await step);
    } finally {
      setupStep = null;
    }
  };

  /** The consent step waits for the person, so it answers at once and reports on the WebSocket. */
  const startConsent = (): SetupResult => {
    const setup = setupActions();
    setupFree();
    const current = { abort: new AbortController(), waiting: false };
    consent = current;
    const waiting = (): void => {
      current.waiting = true;
      hub.broadcast({ topic: 'setup', data: { state: 'waiting' } });
    };
    setupStep = setup
      .consent(hub.channel, current.abort.signal, waiting)
      .catch(failedStep)
      .then((result) => {
        consent = null;
        setupStep = null;
        hub.broadcast({ topic: 'setup', data: { state: 'ended', ...logged(result) } });
      });
    return { ok: true, message: 'Opening Google in the search browser…' };
  };

  const act = async (action: string): Promise<ActionResponse> => {
    const engine = runs.current?.engine;
    if (!engine) return { ok: false, reason: 'no workbook is loaded' };
    if (runs.opening) return { ok: false, reason: 'another workbook is being opened' };
    // The setup check and the setup actions use the same browser profile.
    const busy = { ok: false, reason: 'finish the setup step in progress first' };
    try {
      switch (action) {
        case 'start':
          await preflight?.catch(() => {});
          if (setupStep) return busy;
          await engine.start();
          return { ok: true };
        case 'pause':
          await engine.pause();
          return { ok: true };
        case 'resume':
          await preflight?.catch(() => {});
          if (setupStep) return busy;
          return await engine.resume();
        case 'stop':
          await engine.stop();
          return { ok: true };
        default: {
          const count = await engine.retryFailed();
          log('info', `${count} failed rows queued again`);
          return count > 0 ? { ok: true } : { ok: false, reason: 'no failed rows with attempts left' };
        }
      }
    } catch (error) {
      log('warn', message(error));
      return { ok: false, reason: message(error) };
    } finally {
      publishStatus();
    }
  };

  const putConfig = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const patch = await readJson(req);
    try {
      const next = config.update(patch, 'ui', { runActive: runs.active });
      await config.save();
      log('info', 'settings saved');
      sendJson(res, 200, next);
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      sendJson(res, 400, { errors: error.errors });
    }
  };

  const screenshot = async (res: ServerResponse, runId: string, file: string): Promise<void> => {
    const run = runs.current;
    const type = MIME[path.extname(file).toLowerCase()];
    // One plain file name: nothing that could climb out of the screenshots folder.
    if (!run || run.runId !== runId || !/^[^\\/:\0]+\.(jpe?g|png)$/i.test(file) || !type) {
      throw new HttpError(404, 'no such screenshot');
    }
    const body = await readFile(path.join(run.runFolder, SCREENSHOT_DIR, file)).catch(() => {
      throw new HttpError(404, 'no such screenshot');
    });
    send(res, 200, type, body);
  };

  const integer = (value: string | null, fallback: number): number => {
    const number = value === null ? NaN : Number(value);
    return Number.isSafeInteger(number) && number >= 0 ? number : fallback;
  };

  const api = async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> => {
    const route = `${req.method} ${url.pathname}`;
    const runAction = /^POST \/api\/run\/(start|pause|resume|stop|retry-failed)$/.exec(route);
    if (runAction) return sendJson(res, 200, await act(runAction[1]!));
    switch (route) {
      case 'GET /api/state':
        return sendJson(res, 200, { ...runs.state(), ...shown(runs.status()) });
      case 'POST /api/workbook': {
        let name: string;
        try {
          name = decodeURIComponent(String(req.headers['x-file-name'] ?? ''));
        } catch {
          throw new HttpError(400, 'x-file-name is not percent-encoded UTF-8');
        }
        if (name === '') throw new HttpError(400, 'the x-file-name header is missing');
        return sendJson(res, 200, await runs.upload(await readBody(req, UPLOAD_LIMIT), name));
      }
      case 'GET /api/workbook/guide':
        return sendJson(res, 200, workbookGuide(config.get().input));
      case 'GET /api/workbook/template':
        return send(res, 200, XLSX_TYPE, await buildTemplate(config.get().input));
      case 'POST /api/preview':
        return sendJson(res, 200, await runs.preview((await readJson(req)) as unknown as PreviewRequest));
      case 'POST /api/run':
        return sendJson(res, 200, await runs.create((await readJson(req)) as unknown as RunRequest));
      case 'GET /api/rows': {
        const limit = Math.min(integer(url.searchParams.get('limit'), 100), MAX_ROWS_PER_REQUEST);
        const offset = integer(url.searchParams.get('offset'), 0);
        return sendJson(res, 200, runs.rows(url.searchParams.get('status'), offset, limit));
      }
      case 'GET /api/metrics': {
        const events = [];
        const run = runs.current;
        if (run) for await (const event of run.journal.readAll()) events.push(event);
        // The rows still to search, which only the engine knows and the time estimate needs.
        const counts = run?.engine.status().counts;
        const remaining = counts && counts.pending + counts['in-progress'];
        return sendJson(res, 200, options.computeMetrics(events, Date.now(), remaining));
      }
      case 'GET /api/history':
        return sendJson(res, 200, await readHistory(options.historyDir));
      case 'GET /api/config':
        return sendJson(res, 200, config.get());
      case 'PUT /api/config':
        return putConfig(req, res);
      case 'GET /api/config/schema':
        return sendJson(res, 200, { settings: SETTINGS, warnings: [...(config.warnings ?? [])] });
      case 'GET /api/preflight':
        return sendJson(res, 200, await runPreflight());
      case 'GET /api/setup': {
        const info = await setupActions().info();
        return sendJson(res, 200, { ...info, consentWaiting: consent?.waiting ?? false } satisfies SetupResponse);
      }
      case 'POST /api/setup/copy-extension': {
        const setup = setupActions();
        return sendJson(res, 200, await setupAction(() => setup.copyExtension()));
      }
      case 'POST /api/setup/download-extension': {
        const setup = setupActions();
        return sendJson(res, 200, await setupAction(() => setup.downloadExtension()));
      }
      case 'POST /api/setup/extension-folder': {
        const setup = setupActions();
        const { folder } = (await readJson(req)) as unknown as SetupFolderRequest;
        if (typeof folder !== 'string' || folder.trim() === '') throw new HttpError(400, 'name the extension folder');
        return sendJson(res, 200, await setupAction(() => setup.useExtensionFolder(folder.trim())));
      }
      case 'POST /api/setup/reset-profile': {
        const setup = setupActions();
        return sendJson(res, 200, await setupAction(() => setup.resetProfile()));
      }
      case 'POST /api/setup/consent':
        return sendJson(res, 200, startConsent());
      case 'POST /api/setup/consent/cancel':
        if (!consent) return sendJson(res, 200, { ok: false, reason: 'no consent page is open' });
        consent.abort.abort();
        return sendJson(res, 200, { ok: true });
      case 'POST /api/open-folder': {
        const folder = runs.current?.runFolder;
        if (!folder) return sendJson(res, 200, { ok: false, reason: 'no workbook is loaded' });
        try {
          await (options.openFolder ?? openInExplorer)(folder);
          return sendJson(res, 200, { ok: true });
        } catch (error) {
          return sendJson(res, 200, { ok: false, reason: `could not open ${folder}: ${message(error)}` });
        }
      }
      case 'POST /api/focus':
        return sendJson(res, 200, await focus());
      case 'POST /api/quit':
        res.once('finish', () => {
          void (async () => {
            await runs.current?.engine.stop().catch((error) => log('warn', message(error)));
            await options.onQuit?.();
          })();
        });
        return sendJson(res, 200, { ok: true });
      default:
        throw new HttpError(404, `no route ${route}`);
    }
  };

  const staticFile = async (req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> => {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'method not allowed');
    const name = pathname === '/' ? '/index.html' : pathname;
    let decoded: string;
    try {
      decoded = decodeURIComponent(name);
    } catch {
      throw new HttpError(404, 'not found');
    }
    const file = path.join(uiDir, decoded);
    if (!file.startsWith(uiDir + path.sep) || decoded.includes('\0')) throw new HttpError(404, 'not found');
    const type = MIME[path.extname(name).toLowerCase()];
    if (!type) throw new HttpError(404, 'not found');
    const body = await readFile(file).catch(() => {
      throw new HttpError(404, 'not found');
    });
    send(res, 200, type, body);
  };

  const hostAllowed = (req: IncomingMessage): boolean =>
    req.headers.host === `127.0.0.1:${port}` || req.headers.host === `localhost:${port}`;

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!hostAllowed(req)) throw new HttpError(403, 'unexpected Host header');
    const url = new URL(req.url ?? '/', 'http://localhost');
    const protectedPath = /^\/(api|runs)(\/|$)/.test(url.pathname);
    if (!protectedPath) return staticFile(req, res, url.pathname);
    if (!sameToken(req.headers['x-rankcheck-token'], token)) throw new HttpError(401, 'missing or wrong token');
    if (url.pathname.startsWith('/api/')) return api(req, res, url);
    const shot = /^\/runs\/([^/]+)\/screenshots\/([^/]+)$/.exec(url.pathname);
    if (req.method !== 'GET' || !shot) throw new HttpError(404, 'not found');
    let names: string[];
    try {
      names = [decodeURIComponent(shot[1]!), decodeURIComponent(shot[2]!)];
    } catch {
      throw new HttpError(404, 'not found');
    }
    return screenshot(res, names[0]!, names[1]!);
  };

  const server: Server = createServer((req, res) => {
    handle(req, res).catch((error) => {
      const status = error instanceof HttpError ? error.status : 500;
      if (status === 500) log('warn', `${req.method} ${req.url?.split('?')[0]}: ${message(error)}`);
      if (res.headersSent) res.destroy();
      else sendJson(res, status, { error: message(error) });
      req.resume();
    });
  });

  const sockets = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => socket.destroy());
    const refuse = (status: string): void => {
      const headers = Object.entries(SECURITY_HEADERS).map(([k, v]) => `${k}: ${v}\r\n`);
      socket.end(`HTTP/1.1 ${status}\r\n${headers.join('')}connection: close\r\ncontent-length: 0\r\n\r\n`);
    };
    const url = new URL(req.url ?? '/', 'http://localhost');
    const { origin, host } = req.headers;
    if (!hostAllowed(req) || (origin !== undefined && origin !== `http://${host}`)) return refuse('403 Forbidden');
    if (url.pathname !== '/ws') return refuse('404 Not Found');
    if (!sameToken(url.searchParams.get('token'), token)) return refuse('401 Unauthorized');
    sockets.handleUpgrade(req, socket, head, (client) => {
      hub.add(client, [{ topic: 'status', data: shown(runs.status()) }]);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  port = (server.address() as AddressInfo).port;
  const offConfig = config.onChange((_next, keys) => log('info', `settings changed: ${keys.join(', ')}`));

  return {
    port,
    token,
    url: `http://127.0.0.1:${port}/#${token}`,
    channel: hub.channel,
    log,
    setNotice(text) {
      if (text === notice) return;
      notice = text;
      if (text) log('warn', text);
      publishStatus();
    },
    currentRun: () => runs.current,
    onRunOpened(listener) {
      runOpenedListeners.add(listener);
      return () => void runOpenedListeners.delete(listener);
    },
    async close() {
      // A consent page left open has a browser behind it, which must be closed first.
      consent?.abort.abort();
      await setupStep?.catch(() => {});
      offConfig();
      for (const off of unsubscribe.splice(0)) off();
      hub.close();
      sockets.close();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
