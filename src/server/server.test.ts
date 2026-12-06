import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { WebSocket } from 'ws';
import { openConfigStore } from '../config/index.ts';
import type {
  ActionResponse,
  ConfigSchemaResponse,
  EngineStatus,
  MetricsResponse,
  PreflightResponse,
  PreviewResponse,
  RowsResponse,
  RunResponse,
  SetupResponse,
  StateResponse,
  WorkbookGuide,
  WorkbookUploadResponse,
  WsServerMsg,
} from '../contracts/index.ts';
import { createHandoffBridge } from '../handoff/bridge.ts';
import { computeMetrics } from '../metrics/index.ts';
import { workbookIO } from '../workbook/index.ts';
import { estimateMs } from './estimate.ts';
import { parseCsv, readHistory } from './history.ts';
import { fileManager, openInExplorer, type ServerOptions, startServer } from './server.ts';
import { FAKE_PREFLIGHT, FakeEngine, fakeSetup, sampleWorkbook } from './testing.ts';
import { claimInstance, LOCK_FILE } from './window.ts';

interface Harness {
  dir: string;
  server: Awaited<ReturnType<typeof startServer>>;
  engines: FakeEngine[];
  remaining: (number | undefined)[];
  opened: string[];
  focused: number;
  quit: number;
  call<T = any>(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<T>;
  raw(method: string, path: string, headers?: Record<string, string>): Promise<{ status: number; body: Buffer }>;
}

async function harness(
  t: TestContext,
  options: Partial<ServerOptions> & { stepMs?: number; attentionAt?: number | null } = {},
): Promise<Harness> {
  const dir = await mkdtemp(path.join(tmpdir(), 'rankcheck-server-'));
  const config = await openConfigStore({ path: path.join(dir, 'config.toml') });
  config.update({ output: { dir: path.join(dir, 'runs') } }, 'file');
  const bridge = createHandoffBridge();
  const h = { dir, engines: [], remaining: [], opened: [], focused: 0, quit: 0 } as unknown as Harness;
  h.server = await startServer({
    config,
    workbook: workbookIO,
    createEngine: (context) => {
      const engine = new FakeEngine(context, {
        bridge,
        stepMs: options.stepMs ?? 5,
        attentionAt: options.attentionAt ?? null,
      });
      h.engines.push(engine);
      return engine;
    },
    computeMetrics: (events, now, remaining) => {
      h.remaining.push(remaining);
      return computeMetrics(events, now, remaining);
    },
    preflight: async () => FAKE_PREFLIGHT,
    historyDir: dir,
    appVersion: '1.2.3',
    focusWindow: async () => void h.focused++,
    openFolder: async (folder) => void h.opened.push(folder),
    onQuit: () => void h.quit++,
    ...options,
  });
  t.after(async () => {
    await h.engines.at(-1)?.stop();
    await h.server.close();
  });

  const base = `http://127.0.0.1:${h.server.port}`;
  h.call = async <T>(method: string, route: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(base + route, {
      method,
      headers: { 'x-rankcheck-token': h.server.token, ...headers },
      body: body === undefined ? undefined : body instanceof Uint8Array ? (body as BodyInit) : JSON.stringify(body),
    });
    return { status: response.status, ...((await response.json()) as object) } as T;
  };
  // node:http, because fetch does not let a test choose the Host header.
  h.raw = (method, route, headers = {}) =>
    new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: h.server.port, path: route, method, headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode!, body: Buffer.concat(chunks) }));
      });
      req.on('error', reject);
      req.end();
    });
  return h;
}

const until = async (what: string, test: () => boolean | Promise<boolean>): Promise<void> => {
  const deadline = Date.now() + 5000;
  while (!(await test())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

const list = async <T>(h: Harness, route: string): Promise<T> =>
  JSON.parse((await h.raw('GET', route, { 'x-rankcheck-token': h.server.token })).body.toString()) as T;

const upload = (h: Harness, bytes: Uint8Array, name = 'keywords déc.xlsx') =>
  h.call<WorkbookUploadResponse & { status: number; error?: string }>('POST', '/api/workbook', bytes, {
    'x-file-name': encodeURIComponent(name),
  });

const columns = { keyword: 'A', url: 'B', ranking: 'C', headerRow: 1 };

async function openRun(h: Harness, rows = 6, bytes?: Uint8Array) {
  const uploaded = await upload(h, bytes ?? (await sampleWorkbook(rows)));
  const created = await h.call<RunResponse & { status: number }>('POST', '/api/run', {
    uploadId: uploaded.uploadId,
    sheet: 'Sheet1',
    columns,
    mode: 'new',
  });
  assert.equal(created.status, 200);
  return created;
}

const finished = (h: Harness) => until('the run to finish', () => h.engines.at(-1)!.status().phase === 'finished');

test('every /api and /runs request needs the token', async (t) => {
  const h = await harness(t);
  const routes = [
    ['GET', '/api/state'],
    ['POST', '/api/workbook'],
    ['GET', '/api/workbook/guide'],
    ['GET', '/api/workbook/template'],
    ['POST', '/api/preview'],
    ['POST', '/api/run'],
    ['POST', '/api/run/start'],
    ['GET', '/api/rows'],
    ['GET', '/api/metrics'],
    ['GET', '/api/history'],
    ['GET', '/api/config'],
    ['PUT', '/api/config'],
    ['GET', '/api/config/schema'],
    ['GET', '/api/preflight'],
    ['POST', '/api/open-folder'],
    ['POST', '/api/focus'],
    ['POST', '/api/quit'],
    ['GET', '/runs/x/screenshots/a.jpg'],
  ] as const;
  for (const [method, route] of routes) {
    assert.equal((await h.raw(method, route)).status, 401, `${method} ${route} without a token`);
    const wrong = await h.raw(method, route, { 'x-rankcheck-token': `${h.server.token}x` });
    assert.equal(wrong.status, 401, `${method} ${route} with a wrong token`);
  }
  assert.equal(h.focused + h.quit, 0);
});

test('a Host other than the loopback address and port gets 403, token or not', async (t) => {
  const h = await harness(t);
  const token = { 'x-rankcheck-token': h.server.token };
  for (const host of ['evil.example', `evil.example:${h.server.port}`, '127.0.0.1', `127.0.0.1:${h.server.port + 1}`]) {
    for (const route of ['/', '/app.js', '/api/state']) {
      assert.equal((await h.raw('GET', route, { ...token, host })).status, 403, `${route} for ${host}`);
    }
  }
  for (const host of [`127.0.0.1:${h.server.port}`, `localhost:${h.server.port}`]) {
    assert.equal((await h.raw('GET', '/api/state', { ...token, host })).status, 200);
  }
});

test('static files are served without a token, and nothing outside the ui folder', async (t) => {
  const h = await harness(t);
  const index = await h.raw('GET', '/');
  assert.equal(index.status, 200);
  assert.match(index.body.toString(), /<title>rankcheck<\/title>/);
  for (const file of ['app.js', 'styles.css', 'handoff-view.js', 'attention.js']) {
    assert.equal((await h.raw('GET', `/${file}`)).status, 200, file);
  }
  for (const route of ['/README.md', '/%2e%2e%2fpackage.json', '/..%2f..%2fpackage.json', '/%zz', '/nothing.js']) {
    assert.equal((await h.raw('GET', route)).status, 404, route);
  }
  assert.equal((await h.raw('POST', '/app.js')).status, 405);
  assert.equal(h.server.url, `http://127.0.0.1:${h.server.port}/#${h.server.token}`);
});

test('state before any run is idle with no run', async (t) => {
  const h = await harness(t);
  const state = await h.call<StateResponse>('GET', '/api/state');
  assert.equal(state.phase, 'idle');
  assert.equal(state.run, null);
  assert.deepEqual(await h.call('POST', '/api/run/start'), {
    status: 200,
    ok: false,
    reason: 'no workbook is loaded',
  });
  assert.deepEqual(await list<RowsResponse>(h, '/api/rows'), { total: 0, rows: [] });
  const metrics = await h.call<MetricsResponse>('GET', '/api/metrics');
  assert.equal(metrics.run.pageLoads, 0);
  assert.equal(metrics.run.etaMs, null);
});

test('upload, preview and run creation', async (t) => {
  const h = await harness(t);
  const uploaded = await upload(h, await sampleWorkbook(10));
  assert.deepEqual(uploaded.info.sheets, ['Sheet1']);
  assert.deepEqual(uploaded.info.detected.Sheet1, columns);
  assert.deepEqual(uploaded.resumeCandidates, []);

  const preview = await h.call<PreviewResponse>('POST', '/api/preview', {
    uploadId: uploaded.uploadId,
    sheet: 'Sheet1',
    columns,
  });
  assert.deepEqual(preview.headers, { keyword: 'Keyword', url: 'URL', ranking: 'Ranking' });
  assert.equal(preview.total, 10);
  assert.equal(preview.toSearch, 10);
  assert.equal(preview.rows.length, 8);
  assert.equal(preview.rows[0]!.key.row, 2);
  assert.deepEqual(preview.domains, [{ domain: 'example.com', rows: 10 }]);

  const created = await openRun(h, 10);
  assert.equal(created.total, 10);
  assert.ok(created.estimateMs > 0);
  const state = await h.call<StateResponse>('GET', '/api/state');
  assert.equal(state.run!.runId, created.runId);
  assert.equal(state.run!.fileName, 'keywords déc.xlsx');
  assert.equal(state.counts.pending, 10);

  const folder = state.run!.folder;
  const info = JSON.parse(await readFile(path.join(folder, 'run.json'), 'utf8'));
  assert.equal(info.appVersion, '1.2.3');
  assert.deepEqual(info.columns, columns);
  assert.ok((await readFile(path.join(folder, 'input', 'keywords déc.xlsx'))).length > 0);
  assert.match(await readFile(path.join(folder, 'journal.jsonl'), 'utf8'), /"t":"run-created"/);
});

test('the estimate at the default settings is 8 to 10 hours for 800 rows', async (t) => {
  const h = await harness(t);
  const config = await h.call('GET', '/api/config');
  const hours = estimateMs(800, config.pacing) / 3_600_000;
  assert.ok(hours > 8 && hours < 10, `${hours} h`);
});

test('the guide and the template are offered, and the template opens as a run', async (t) => {
  const h = await harness(t);
  const guide = await h.call<WorkbookGuide>('GET', '/api/workbook/guide');
  assert.equal(guide.headerRow, 1);
  assert.deepEqual(
    guide.columns.map((c) => c.field),
    ['keyword', 'url', 'ranking'],
  );
  assert.equal(guide.templateName, 'rankcheck-template.xlsx');

  const response = await h.raw('GET', '/api/workbook/template', { 'x-rankcheck-token': h.server.token });
  assert.equal(response.status, 200);
  const uploaded = await upload(h, response.body, guide.templateName);
  assert.equal(uploaded.status, 200);
  assert.deepEqual(uploaded.info.warnings, []);
  assert.deepEqual(uploaded.info.detected.Keywords, { headerRow: 1, keyword: 'A', url: 'B', ranking: 'C' });
  const preview = await h.call<PreviewResponse & { status: number }>('POST', '/api/preview', {
    uploadId: uploaded.uploadId,
    sheet: 'Keywords',
    columns,
  });
  assert.deepEqual([preview.status, preview.total, preview.toSearch], [200, 1, 0]);
  assert.equal((await h.raw('GET', '/api/workbook/template')).status, 401);
});

test('bad uploads and run requests are refused with a message', async (t) => {
  const h = await harness(t);
  const bad = await upload(h, new Uint8Array([1, 2, 3]), 'notes.xlsx');
  assert.equal(bad.status, 400);
  assert.match(bad.error!, /not an \.xlsx workbook/);
  assert.equal((await h.call('POST', '/api/workbook', new Uint8Array(1))).status, 400); // no x-file-name

  const { uploadId } = await upload(h, await sampleWorkbook(2));
  const post = (body: object) =>
    h.call('POST', '/api/run', { uploadId, sheet: 'Sheet1', columns, mode: 'new', ...body });
  assert.equal((await post({ uploadId: 'gone' })).status, 404);
  assert.equal((await post({ sheet: 'Other' })).status, 400);
  assert.equal((await post({ columns: { ...columns, url: '7' } })).status, 400);
  assert.equal((await post({ columns: { ...columns, headerRow: 0 } })).status, 400);
  assert.equal((await post({ mode: 'again' })).status, 400);
  assert.equal((await post({ mode: 'resume', runId: 'nothing' })).status, 404);
  assert.equal((await h.raw('GET', '/api/nothing', { 'x-rankcheck-token': h.server.token })).status, 404);
  assert.equal((await h.call('PUT', '/api/config', new TextEncoder().encode('nonsense'))).status, 400);
  assert.equal(h.engines.length, 0);
});

test('controls drive the engine, rows and metrics follow, screenshots are served', async (t) => {
  const h = await harness(t);
  const { runId } = await openRun(h, 6);
  assert.deepEqual(await h.call('POST', '/api/run/start'), { status: 200, ok: true });
  await finished(h);

  const rows = await list<RowsResponse>(h, '/api/rows?limit=2&offset=2');
  assert.equal(rows.total, 6);
  assert.deepEqual(
    rows.rows.map((row) => [row.key.row, row.result?.status]),
    [
      [4, 'FOUND'],
      [5, 'FAILED'],
    ],
  );
  const found = await list<RowsResponse>(h, '/api/rows?status=FOUND');
  assert.deepEqual(
    found.rows.map((row) => row.key.row),
    [2, 4, 6],
  );
  assert.equal((await list<RowsResponse>(h, '/api/rows?status=pending')).total, 0);

  const metrics = await h.call<MetricsResponse>('GET', '/api/metrics');
  assert.equal(metrics.run.rowsDone, 6);
  assert.equal(h.remaining.at(-1), 0);

  const shot = found.rows[0]!.result!.pages[0]!.screenshot!.split('/')[1]!;
  const token = { 'x-rankcheck-token': h.server.token };
  const id = encodeURIComponent(runId); // the name has a space and an accent
  const image = await h.raw('GET', `/runs/${id}/screenshots/${shot}`, token);
  assert.equal(image.status, 200);
  assert.deepEqual([...image.body.subarray(0, 2)], [0xff, 0xd8]);
  for (const route of [
    `/runs/other/screenshots/${shot}`,
    `/runs/${id}/screenshots/..%2Fjournal.jsonl`,
    `/runs/${id}/screenshots/..%2F..%2F${id}%2Fscreenshots%2F${shot}`,
    `/runs/${id}/screenshots/missing.jpg`,
    `/runs/${id}/journal.jsonl`,
  ]) {
    assert.equal((await h.raw('GET', route, token)).status, 404, route);
  }

  assert.deepEqual(await h.call('POST', '/api/run/retry-failed'), { status: 200, ok: true });
  assert.equal((await h.call<ActionResponse>('POST', '/api/run/resume')).ok, false);
  assert.deepEqual(await h.call('POST', '/api/open-folder'), { status: 200, ok: true });
  assert.equal(path.basename(h.opened[0]!), runId);
});

test('metrics get the number of rows still to search', async (t) => {
  const h = await harness(t);
  await openRun(h, 5);
  await h.call('GET', '/api/metrics');
  assert.equal(h.remaining.at(-1), 5);
});

test('an engine that refuses to start gives the reason', async (t) => {
  const h = await harness(t);
  await openRun(h, 2);
  h.engines[0]!.start = async () => {
    throw new Error('Stopped: captcha storm. Resume after 14:00.');
  };
  assert.deepEqual(await h.call('POST', '/api/run/start'), {
    status: 200,
    ok: false,
    reason: 'Stopped: captcha storm. Resume after 14:00.',
  });
});

test('during a run: only live settings change, no preflight, no second run', async (t) => {
  const h = await harness(t, { stepMs: 60_000 });
  const schema = await h.call<ConfigSchemaResponse>('GET', '/api/config/schema');
  assert.equal(schema.settings.find((s) => s.section === 'pacing' && s.key === 'min_gap_s')!.live, true);
  assert.equal(schema.settings.find((s) => s.section === 'google' && s.key === 'domain')!.live, false);
  assert.equal((await h.call<PreflightResponse & { status: number }>('GET', '/api/preflight')).status, 200);

  await openRun(h, 2);
  await h.call('POST', '/api/run/start');

  const live = await h.call('PUT', '/api/config', { pacing: { min_gap_s: 5 } });
  assert.equal(live.status, 200);
  assert.equal(live.pacing.min_gap_s, 5);
  assert.match(await readFile(path.join(h.dir, 'config.toml'), 'utf8'), /^min_gap_s = 5$/m);

  const refused = await h.call('PUT', '/api/config', { google: { domain: 'www.google.co.uk' } });
  assert.equal(refused.status, 400);
  assert.match(refused.errors['google.domain'], /while a run is active/);
  const invalid = await h.call('PUT', '/api/config', { pacing: { max_gap_s: 1 } });
  assert.match(invalid.errors['pacing.min_gap_s'], /must not be greater than/);

  assert.equal((await h.call('GET', '/api/preflight')).status, 409);
  const { uploadId } = await upload(h, await sampleWorkbook(1));
  const second = await h.call('POST', '/api/run', { uploadId, sheet: 'Sheet1', columns, mode: 'new' });
  assert.equal(second.status, 409);

  assert.deepEqual(await h.call('POST', '/api/run/pause'), { status: 200, ok: true });
  assert.equal((await h.call<StateResponse>('GET', '/api/state')).phase, 'paused');
  assert.deepEqual(await h.call('POST', '/api/run/resume'), { status: 200, ok: true });
  assert.deepEqual(await h.call('POST', '/api/run/stop'), { status: 200, ok: true });
  assert.equal((await h.call('PUT', '/api/config', { google: { domain: 'www.google.co.uk' } })).status, 200);
});

test('an earlier run of the same workbook can be resumed, and an edited one carried over', async (t) => {
  const h = await harness(t);
  const bytes = await sampleWorkbook(4);
  const first = await openRun(h, 4, bytes);
  await h.call('POST', '/api/run/start');
  await finished(h);

  const again = await upload(h, bytes);
  assert.equal(again.resumeCandidates.length, 1);
  const [candidate] = again.resumeCandidates;
  assert.deepEqual(
    [candidate!.runId, candidate!.sameInput, candidate!.finished, candidate!.total, candidate!.sheet],
    [first.runId, true, 4, 4, 'Sheet1'],
  );
  const resumed = await h.call<RunResponse>('POST', '/api/run', {
    uploadId: again.uploadId,
    sheet: 'Sheet1',
    columns,
    mode: 'resume',
    runId: first.runId,
  });
  assert.equal(resumed.runId, first.runId);
  assert.equal(resumed.estimateMs, 0);
  assert.equal(h.engines.at(-1)!.status().counts.pending, 0);

  // One more row: the same four keep their results.
  const edited = await upload(h, await sampleWorkbook(5));
  assert.deepEqual(
    edited.resumeCandidates.map((c) => [c.runId, c.sameInput]),
    [[first.runId, false]],
  );
  const refused = await h.call('POST', '/api/run', {
    uploadId: edited.uploadId,
    sheet: 'Sheet1',
    columns,
    mode: 'resume',
    runId: first.runId,
  });
  assert.equal(refused.status, 400);
  const carried = await h.call<RunResponse>('POST', '/api/run', {
    uploadId: edited.uploadId,
    sheet: 'Sheet1',
    columns,
    mode: 'carry-over',
    runId: first.runId,
  });
  assert.notEqual(carried.runId, first.runId);
  assert.equal(h.engines.at(-1)!.status().counts.pending, 1);

  // The carried results are in the new journal, with their screenshots.
  const run = h.server.currentRun()!;
  assert.equal(run.results.size, 4);
  const journal = await readFile(path.join(run.runFolder, 'journal.jsonl'), 'utf8');
  assert.equal(journal.match(/"t":"row-finished"/g)!.length, 4);
  const shot = [...run.results.values()].find((r) => r.status === 'FOUND')!.pages[0]!.screenshot!;
  assert.ok((await readFile(path.join(run.runFolder, shot))).length > 0);
});

test('history.csv files are read as JSON rows, oldest columns first', async (t) => {
  assert.deepEqual(parseCsv('﻿a,b\r\n1,"x, ""y""\nz"\r\n2,\r\n'), [
    ['a', 'b'],
    ['1', 'x, "y"\nz'],
    ['2', ''],
  ]);
  const h = await harness(t);
  assert.deepEqual(await readHistory(path.join(h.dir, 'missing')), []);
  await writeFile(path.join(h.dir, 'history-2.csv'), 'start,rows,tabs\nc,3,1\n');
  await writeFile(path.join(h.dir, 'history.csv'), 'start,rows\na,1\nb,2\n');
  assert.deepEqual(await list(h, '/api/history'), [
    { start: 'a', rows: '1' },
    { start: 'b', rows: '2' },
    { start: 'c', rows: '3', tabs: '1' },
  ]);
});

/** A WebSocket client that keeps what it receives. */
function connect(h: Harness, token = h.server.token, headers: Record<string, string> = {}) {
  const socket = new WebSocket(`ws://127.0.0.1:${h.server.port}/ws?token=${token}`, { headers });
  const messages: WsServerMsg[] = [];
  socket.on('message', (data) => messages.push(JSON.parse(String(data))));
  const opened = new Promise<number>((resolve) => {
    socket.on('open', () => resolve(101));
    socket.on('unexpected-response', (_req, res) => resolve(res.statusCode!));
    socket.on('error', () => resolve(0));
  });
  return { socket, messages, opened };
}

test('the WebSocket checks the token, Host and Origin', async (t) => {
  const h = await harness(t);
  assert.equal(await connect(h, 'wrong').opened, 401);
  assert.equal(await connect(h, h.server.token, { host: 'evil.example' }).opened, 403);
  assert.equal(await connect(h, h.server.token, { origin: 'http://evil.example' }).opened, 403);
  const good = connect(h, h.server.token, { origin: `http://127.0.0.1:${h.server.port}` });
  assert.equal(await good.opened, 101);
  good.socket.close();
});

test('the WebSocket carries status, rows, log and the hand-off both ways; attention focuses the window', async (t) => {
  const h = await harness(t, { attentionAt: 0 });
  const client = connect(h);
  await client.opened;
  await openRun(h, 2);
  await h.call('POST', '/api/run/start');

  const of = <T extends WsServerMsg['topic']>(topic: T) =>
    client.messages.filter((m): m is Extract<WsServerMsg, { topic: T }> => m.topic === topic);
  await until('a frame', () => of('handoff').some((m) => m.data.type === 'frame'));
  assert.equal(h.focused, 1);
  const statuses = (): EngineStatus[] => of('status').map((m) => m.data);
  assert.ok(statuses().some((s) => s.attention?.reason === 'captcha'));

  // A click on the button, in frame pixels, solves the fake captcha through the real bridge.
  for (const action of ['down', 'up'] as const) {
    const data = { type: 'mouse', action, x: 400, y: 255, button: 'left', clickCount: 1, modifiers: 0 };
    client.socket.send(JSON.stringify({ topic: 'handoff', data }));
  }
  client.socket.send('not json');
  await finished(h);
  await until('both rows', () => of('row').length === 2);
  assert.ok(of('handoff').some((m) => m.data.type === 'ended'));
  const lines = of('log').map((m) => m.data.text);
  assert.ok(
    lines.some((line) => /^row 2 "running shoes 1" found at \d+ \(page 1\)$/.test(line)),
    lines.join('\n'),
  );

  // A window that connects later gets the state and the recent lines.
  const late = connect(h);
  await until('the greeting', () => late.messages.some((m) => m.topic === 'log'));
  assert.equal(late.messages[0]!.topic, 'status');
  client.socket.close();
  late.socket.close();
});

test('a notice replaces the banner message until cleared', async (t) => {
  const h = await harness(t);
  await openRun(h, 1);
  h.server.setNotice('Close keywords.ranked.xlsx in Excel to let rankcheck save');
  assert.match((await h.call<StateResponse>('GET', '/api/state')).message!, /Close keywords/);
  h.server.setNotice(null);
  assert.equal((await h.call<StateResponse>('GET', '/api/state')).message, null);
});

test('without setup actions the setup routes do not exist', async (t) => {
  const h = await harness(t);
  assert.equal((await h.call('GET', '/api/setup')).status, 404);
  assert.equal((await h.call('POST', '/api/setup/consent')).status, 404);
});

test('setup actions answer with their result, and wait for a run to be over', async (t) => {
  const setup = fakeSetup();
  const h = await harness(t, { setup: setup.actions, stepMs: 60_000 });
  const info = await h.call<SetupResponse & { status: number }>('GET', '/api/setup');
  assert.deepEqual([info.extension.inChrome, info.consentWaiting], ['0.8.1', false]);
  for (const [route, name] of [
    ['copy-extension', 'copy'],
    ['download-extension', 'download'],
    ['reset-profile', 'reset'],
  ]) {
    assert.deepEqual(await h.call('POST', `/api/setup/${route}`), { status: 200, ok: true, message: `did ${name}` });
  }
  // A failure is an answer for the person, not a server error.
  const folder = await h.call('POST', '/api/setup/extension-folder', { folder: ' C:\\nowhere ' });
  assert.deepEqual(folder, { status: 200, ok: false, message: 'not an unpacked extension: C:\\nowhere' });
  assert.equal((await h.call('POST', '/api/setup/extension-folder', {})).status, 400);

  await openRun(h, 2);
  await h.call('POST', '/api/run/start');
  assert.equal((await h.call('POST', '/api/setup/copy-extension')).status, 409);
  assert.equal((await h.call('POST', '/api/setup/consent')).status, 409);
  assert.deepEqual(setup.calls, ['copy', 'download', 'reset']);
});

test('the consent step reports on the WebSocket, can be cancelled, and holds runs and checks back', async (t) => {
  const setup = fakeSetup();
  const h = await harness(t, { setup: setup.actions });
  const client = connect(h);
  await client.opened;
  const events = () => client.messages.flatMap((m) => (m.topic === 'setup' ? [m.data] : []));
  await openRun(h, 2);

  assert.equal((await h.call('POST', '/api/setup/consent')).ok, true);
  await until('waiting', () => events().length === 1);
  assert.deepEqual(events(), [{ state: 'waiting' }]);
  assert.equal((await h.call<SetupResponse>('GET', '/api/setup')).consentWaiting, true);
  assert.deepEqual(await h.call('POST', '/api/run/start'), {
    status: 200,
    ok: false,
    reason: 'finish the setup step in progress first',
  });
  assert.equal((await h.call('GET', '/api/preflight')).status, 409);
  assert.equal((await h.call('POST', '/api/setup/reset-profile')).status, 409);

  assert.equal((await h.call('POST', '/api/setup/consent/cancel')).ok, true);
  await until('the end', () => events().length === 2);
  assert.deepEqual(events()[1], { state: 'ended', ok: false, message: 'Cancelled.' });
  assert.equal((await h.call('POST', '/api/setup/consent/cancel')).ok, false);

  await h.call('POST', '/api/setup/consent');
  setup.answer();
  await until('the answer', () => events().length === 4);
  assert.deepEqual(events()[3], { state: 'ended', ok: true, message: 'Answered.' });
  assert.equal((await h.call('POST', '/api/run/start')).ok, true);
  await finished(h);
  client.socket.close();
});

test('quit stops the run, then tells the application', async (t) => {
  const h = await harness(t, { stepMs: 60_000 });
  await openRun(h, 2);
  await h.call('POST', '/api/run/start');
  assert.deepEqual(await h.call('POST', '/api/quit'), { status: 200, ok: true });
  await until('quit', () => h.quit === 1);
  assert.equal(h.engines[0]!.status().phase, 'stopped');
});

test('a second start finds the lock and focuses the existing window', async (t) => {
  const h = await harness(t);
  const dir = path.join(h.dir, 'app');
  const first = await claimInstance(dir);
  assert.equal(first.running, false);
  assert.ok(!first.running);
  await first.lock.publish(h.server.port, h.server.token);

  const second = await claimInstance(dir);
  assert.deepEqual(second, { running: true, info: { port: h.server.port, token: h.server.token, pid: process.pid } });
  assert.equal(h.focused, 1);

  await first.lock.release();
  await assert.rejects(readFile(path.join(dir, LOCK_FILE)), { code: 'ENOENT' });
});

test('a second start waits for a first one that is still starting', async (t) => {
  const h = await harness(t);
  const dir = path.join(h.dir, 'app');
  const first = await claimInstance(dir);
  assert.ok(!first.running);
  const second = claimInstance(dir);
  setTimeout(() => void first.lock.publish(h.server.port, h.server.token), 250);
  assert.equal((await second).running, true);
  assert.equal(h.focused, 1);
});

test('a lock left by a crash is taken over', async (t) => {
  const h = await harness(t);
  const dir = path.join(h.dir, 'app');
  const crashed = await claimInstance(dir);
  assert.ok(!crashed.running);
  const file = path.join(dir, LOCK_FILE);
  // Nothing listens there any more; then a half-written file; then a process that never got to listen.
  const gone = await harness(t);
  const { port } = gone.server;
  await gone.server.close();
  for (const content of [
    JSON.stringify({ port, token: 'old', pid: 1 }),
    '{"po',
    '{"port":0,"token":"","pid":999999}',
  ]) {
    await writeFile(file, content);
    const next = await claimInstance(dir, { startingMs: 200, answerMs: 2000 });
    assert.equal(next.running, false, content);
    assert.equal(JSON.parse(await readFile(file, 'utf8')).pid, process.pid);
  }
});

// The real file manager is never started by a test.
test('the folder opens in explorer.exe on Windows, and a file manager that cannot start is reported', async () => {
  assert.equal(fileManager('win32'), 'explorer.exe');
  await assert.rejects(openInExplorer('.', 'rankcheck-no-such-file-manager'), { code: 'ENOENT' });
});
