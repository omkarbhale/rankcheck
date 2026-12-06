// What the end-to-end tests do from outside the application: a temporary user profile with its config.toml, the app
// process, its local API and the person's end of the hand-off.
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import type { HandoffClientMsg, HandoffServerMsg, JournalEvent, WsServerMsg } from '../../src/contracts/index.ts';
import { jpegWidth } from '../../src/handoff/bridge.ts';
import { CAPTCHA_TARGETS, OFFLINE_CHROME_ARG, testExtensionPath } from '../fake-google/index.ts';

const appProcess = fileURLToPath(new URL('./app-process.ts', import.meta.url));
const standIn = fileURLToPath(new URL('../../src/browser/testdata/test-extension', import.meta.url));

/** The real rank extension when a copy was given (RANKCHECK_TEST_EXTENSION), else the stand-in for it. */
export const extensionUnderTest = testExtensionPath() ?? standIn;

export async function until<T>(
  what: string,
  check: () => T | Promise<T>,
  timeoutMs = 60_000,
  everyMs = 50,
): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value as NonNullable<T>;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await delay(everyMs);
  }
}

export const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
};

export interface Profile {
  /** The temporary folder holding everything below. */
  dir: string;
  /** Given to the app as %LOCALAPPDATA%. */
  localAppData: string;
  appDir: string;
  outputDir: string;
  shots: string;
  remove(): Promise<void>;
}

/** A user profile of its own, with a config.toml that paces for tests and cuts the browsers off from the network. */
export async function makeProfile(options: { window?: boolean } = {}): Promise<Profile> {
  const dir = await mkdtemp(path.join(tmpdir(), 'rankcheck-e2e-'));
  const localAppData = path.join(dir, 'local');
  const appDir = path.join(localAppData, 'rankcheck');
  const outputDir = path.join(dir, 'runs');
  await mkdir(appDir, { recursive: true });
  const s = JSON.stringify; // a JSON string is a TOML basic string
  const toml = `
[output]
dir = ${s(outputDir)}

[extension]
path = ${s(extensionUnderTest)}

[chrome]
path = ${s(process.env.RANKCHECK_TEST_CHROME ?? '')}
profile_dir = ${s(path.join(dir, 'worker-profile'))}
extra_args = [${s(OFFLINE_CHROME_ARG)}${options.window ? ', "--headless=new"' : ''}]

[pacing]
min_gap_s = 0
max_gap_s = 0
page2_min_gap_s = 0
page2_max_gap_s = 0
break_every_min = 1000
break_every_max = 1000

[captcha]
solve_timeout_s = 120
cooldown_min_s = 0
cooldown_max_s = 0
backoff_factor = 1

[ui]
open_window = ${options.window ? 'true' : 'false'}
`;
  await writeFile(path.join(appDir, 'config.toml'), toml);
  return {
    dir,
    localAppData,
    appDir,
    outputDir,
    shots: path.join(dir, 'shots.jsonl'),
    remove: () => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }),
  };
}

export interface Api {
  port: number;
  token: string;
  get<T>(route: string): Promise<T>;
  post<T>(route: string, body?: unknown): Promise<T>;
  upload<T>(fileName: string, bytes: Uint8Array): Promise<T>;
  /** The raw bytes of a download route. */
  download(route: string): Promise<Uint8Array>;
}

export function apiOf(port: number, token: string): Api {
  const call = async <T>(method: string, route: string, body?: BodyInit, headers: Record<string, string> = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, {
      method,
      headers: { 'x-rankcheck-token': token, ...headers },
      body,
    });
    const value = (await response.json()) as T;
    if (!response.ok) throw new Error(`${method} ${route}: ${response.status} ${JSON.stringify(value)}`);
    return value;
  };
  return {
    port,
    token,
    get: (route) => call('GET', route),
    post: (route, body) => call('POST', route, body === undefined ? undefined : JSON.stringify(body)),
    download: async (route) => {
      const response = await fetch(`http://127.0.0.1:${port}${route}`, { headers: { 'x-rankcheck-token': token } });
      if (!response.ok) throw new Error(`GET ${route}: ${response.status}`);
      return new Uint8Array(await response.arrayBuffer());
    },
    upload: (fileName, bytes) =>
      call('POST', '/api/workbook', bytes as Uint8Array<ArrayBuffer>, {
        'x-file-name': encodeURIComponent(fileName),
      }),
  };
}

export interface AppProcess {
  child: ChildProcess;
  api: Api;
  /** Every worker browser it has started for a run. */
  browserPids: number[];
  output(): string;
  /** The exit code, or the signal's name. */
  exited: Promise<number | string>;
  /** Ends the process without a chance to clean up, and waits for its browsers to be gone. */
  kill(): Promise<void>;
}

export async function startAppProcess(profile: Profile): Promise<AppProcess> {
  const child = spawn(process.execPath, [appProcess], {
    env: { ...process.env, LOCALAPPDATA: profile.localAppData, E2E_SHOTS: profile.shots },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let output = '';
  child.stdout!.on('data', (data) => (output += data));
  child.stderr!.on('data', (data) => (output += data));
  const browserPids: number[] = [];
  let url = '';
  child.on('message', (message: { url?: string; browserPid?: number }) => {
    if (message.url) url = message.url;
    if (message.browserPid) browserPids.push(message.browserPid);
  });
  const exited = new Promise<number | string>((resolve) =>
    child.once('exit', (code, signal) => resolve(code ?? signal!)),
  );
  await until('the application to start', () => {
    if (child.exitCode !== null) throw new Error(`the application exited:\n${output}`);
    return url;
  });
  const address = new URL(url);

  const browsersGone = async (): Promise<void> => {
    // Chrome ends on its own once its pipe closes; one that does not would hold the profile.
    await until('the browsers to end', () => !browserPids.some(alive), 15_000).catch(() => {
      for (const pid of browserPids.filter(alive)) process.kill(pid, 'SIGKILL');
    });
  };

  return {
    child,
    api: apiOf(Number(address.port), address.hash.slice(1)),
    browserPids,
    output: () => output,
    exited,
    async kill() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
      await browsersGone();
    },
  };
}

type Frame = Extract<HandoffServerMsg, { type: 'frame' }>;

export interface Person {
  /** Every message of every topic, in order. */
  readonly messages: readonly WsServerMsg[];
  /** Waits for the live view, then clicks the captcha's button until the view ends. Resolves with its outcome. */
  solveCaptcha(): Promise<string>;
  close(): void;
}

/** The person at the window: a WebSocket client that acknowledges frames and sends mouse input back. */
export async function connectPerson(api: Api): Promise<Person> {
  const socket = new WebSocket(`ws://127.0.0.1:${api.port}/ws?token=${api.token}`);
  const messages: WsServerMsg[] = [];
  let frame: Frame | null = null;
  let ended: string | null = null;
  const send = (data: HandoffClientMsg): void => socket.send(JSON.stringify({ topic: 'handoff', data }));
  socket.on('message', (data) => {
    const message = JSON.parse(String(data)) as WsServerMsg;
    messages.push(message);
    if (message.topic !== 'handoff') return;
    if (message.data.type === 'ended') ended = message.data.outcome;
    else {
      frame = message.data;
      ended = null;
      send({ type: 'ack', seq: message.data.seq });
    }
  });
  await new Promise((resolve, reject) => socket.once('open', resolve).once('error', reject));

  const click = (css: { x: number; y: number }): void => {
    const { jpegBase64, meta } = frame!;
    const scale = jpegWidth(Buffer.from(jpegBase64, 'base64'))! / meta.deviceWidth;
    const at = {
      x: css.x * meta.pageScaleFactor * scale,
      y: (css.y * meta.pageScaleFactor + meta.offsetTop) * scale,
    };
    for (const action of ['move', 'down', 'up'] as const) {
      const button = action === 'move' ? 'none' : 'left';
      send({ type: 'mouse', action, ...at, button, clickCount: action === 'move' ? 0 : 1, modifiers: 0 });
    }
  };

  return {
    messages,
    async solveCaptcha() {
      await until('a frame of the captcha', () => frame);
      // A person looks before clicking, and clicks again if nothing happens: the captcha's iframe may still be
      // loading. The wait is long enough that a solved page has ended the view before any second click.
      for (let attempt = 0; attempt < 10; attempt++) {
        await delay(1000);
        if (ended) return ended;
        click(CAPTCHA_TARGETS.button);
        const outcome = await until('the view to end', () => ended, 4000).catch(() => null);
        if (outcome) return outcome;
      }
      throw new Error('the captcha was not solved');
    },
    close: () => socket.close(),
  };
}

/** The journal as it is on disk now; a line still being written is left out. */
export async function readJournal(runFolder: string): Promise<JournalEvent[]> {
  const text = await readFile(path.join(runFolder, 'journal.jsonl'), 'utf8').catch(() => '');
  return text.split('\n').flatMap((line) => {
    try {
      return line ? [JSON.parse(line) as JournalEvent] : [];
    } catch {
      return [];
    }
  });
}
