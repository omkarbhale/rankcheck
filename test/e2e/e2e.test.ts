// WP11's acceptance: the whole application against headless Chrome, the fake Google and the rank extension.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import ExcelJS from 'exceljs';
import type {
  ActionResponse,
  JournalEvent,
  MetricsResponse,
  PreflightResponse,
  ResumeCandidate,
  RowsResponse,
  RunResponse,
  StateResponse,
  WorkbookUploadResponse,
} from '../../src/contracts/index.ts';
import { testChromeSkip, testExtensionPath } from '../fake-google/index.ts';
import {
  alive,
  apiOf,
  type AppProcess,
  connectPerson,
  makeProfile,
  type Person,
  readJournal,
  startAppProcess,
  until,
} from './harness.ts';

const main = fileURLToPath(new URL('../../src/main.ts', import.meta.url));

const ROWS = 30;
const FIRST_ROW = 2; // under the header
const CAPTCHA_ROW = 12;
const KILL_ROW = 20;

interface Expected {
  keyword: string;
  url: string;
  status: 'FOUND' | 'NOT_IN_TOP_20' | 'SKIPPED';
  rank: number | null;
}

/** Sheet row → what is in it and what must come out. The query names the fake Google's scenario. */
function sheetRow(row: number): Expected {
  const url = 'https://www.example.com/landing';
  const found = (scenario: string, rank: number): Expected => ({
    keyword: `${scenario} #${row}`,
    url,
    status: 'FOUND',
    rank,
  });
  const missed = (scenario: string): Expected => ({
    keyword: `${scenario} #${row}`,
    url,
    status: 'NOT_IN_TOP_20',
    rank: null,
  });
  if (row === CAPTCHA_ROW) return found('captcha-once', 4);
  if (row === KILL_ROW) return found('slow', 4); // slow, so that the kill lands inside the row
  if (row === 7) return { keyword: 'a row without a usable address', url: '', status: 'SKIPPED', rank: null };
  if (row === 25) return { keyword: '', url, status: 'SKIPPED', rank: null };
  const kinds = [
    () => found('found-p1', 4),
    () => found('found-p2', 13),
    () => missed('not-found'),
    () => found('sitelinks', 1),
    () => found('corrected', 2),
    () => missed('no-results'),
  ];
  return kinds[row % kinds.length]!();
}

const rowNumbers = Array.from({ length: ROWS }, (_, i) => FIRST_ROW + i);

async function inputWorkbook(): Promise<Uint8Array> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Keywords');
  sheet.addRow(['Keyword', 'URL', 'Ranking', 'Comment']);
  for (const row of rowNumbers) {
    const { keyword, url } = sheetRow(row);
    sheet.addRow([keyword, url, null, `kept ${row}`]);
  }
  return new Uint8Array(await workbook.xlsx.writeBuffer());
}

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const rowOf = (rowId: string): number => Number(rowId.split('\u0000')[1]);

const finishedRows = (events: JournalEvent[]): number[] =>
  events.flatMap((e) => (e.t === 'row-finished' ? [e.result.key.row] : []));

const exists = (file: string): Promise<boolean> =>
  access(file).then(
    () => true,
    () => false,
  );

describe('end to end', { skip: testChromeSkip(), timeout: 900_000 }, () => {
  const apps: AppProcess[] = [];
  const people: Person[] = [];
  const cleanups: (() => Promise<void>)[] = [];
  after(async () => {
    for (const person of people) person.close();
    for (const app of apps) await app.kill();
    for (const cleanup of cleanups) await cleanup();
  });

  test('30 rows with a captcha, a kill and a resume give the filled workbook', async (t) => {
    t.diagnostic(testExtensionPath() ? 'with the real rank extension' : 'with the stand-in extension');
    const profile = await makeProfile();
    cleanups.push(profile.remove);
    const inputFile = path.join(profile.dir, 'keywords.xlsx');
    const input = await inputWorkbook();
    await writeFile(inputFile, input);
    const run = { sheet: 'Keywords', columns: { keyword: 'A', url: 'B', ranking: 'C', headerRow: 1 } };

    // ---- The first start ----
    const first = await startAppProcess(profile);
    apps.push(first);
    const preflight = await first.api.get<PreflightResponse>('/api/preflight');
    assert.deepEqual(
      preflight.filter((check) => !check.ok),
      [],
    );
    const uploaded = await first.api.upload<WorkbookUploadResponse>('keywords.xlsx', input);
    assert.deepEqual(uploaded.resumeCandidates, []);
    const created = await first.api.post<RunResponse>('/api/run', {
      ...run,
      uploadId: uploaded.uploadId,
      mode: 'new',
    });
    assert.equal(created.total, ROWS);
    const runFolder = (await first.api.get<StateResponse>('/api/state')).run!.folder;
    const person = await connectPerson(first.api);
    people.push(person);
    assert.deepEqual(await first.api.post<ActionResponse>('/api/run/start'), { ok: true });

    // The captcha on row 12, solved by the person over the WebSocket.
    const waiting = await until(
      'the captcha',
      async () => {
        const state = await first.api.get<StateResponse>('/api/state');
        return state.phase === 'attention' ? state : null;
      },
      180_000,
    );
    assert.equal(waiting.attention!.reason, 'captcha');
    assert.deepEqual(
      waiting.current.map((current) => rowOf(current.rowId)),
      [CAPTCHA_ROW],
    );
    assert.equal(await person.solveCaptcha(), 'resolved');

    // Killed while row 20 is being searched.
    await until(
      `row ${KILL_ROW} to start`,
      async () => (await readJournal(runFolder)).some((e) => e.t === 'row-started' && rowOf(e.rowId) === KILL_ROW),
      180_000,
    );
    person.close();
    await first.kill();
    const before = await readJournal(runFolder);
    const done = finishedRows(before);
    assert.deepEqual(
      done,
      rowNumbers.filter((row) => row < KILL_ROW),
    );

    // ---- The restart ----
    const second = await startAppProcess(profile);
    apps.push(second);
    const again = await second.api.upload<WorkbookUploadResponse>('keywords.xlsx', input);
    const candidate = again.resumeCandidates.find((c: ResumeCandidate) => c.sameInput)!;
    assert.equal(candidate.finished, done.length);
    await second.api.post('/api/run', { ...run, uploadId: again.uploadId, mode: 'resume', runId: candidate.runId });
    assert.equal((await second.api.get<StateResponse>('/api/state')).run!.folder, runFolder);
    await second.api.post('/api/run/start');
    await until(
      'the run to finish',
      async () => (await second.api.get<StateResponse>('/api/state')).phase === 'finished',
      300_000,
      250,
    );

    // No finished row was searched again.
    const events = await until('the final save', async () => {
      const all = await readJournal(runFolder);
      const end = all.findLastIndex((e) => e.t === 'run-state' && e.state === 'finished');
      return all.slice(end).some((e) => e.t === 'workbook-saved' && e.rows === ROWS) ? all : null;
    });
    const redone = events
      .slice(before.length)
      .flatMap((e) => (e.t === 'row-started' && done.includes(rowOf(e.rowId)) ? [rowOf(e.rowId)] : []));
    assert.deepEqual(redone, []);
    assert.deepEqual(
      finishedRows(events).toSorted((a, b) => a - b),
      rowNumbers,
      'every row finished exactly once',
    );
    assert.equal(events.filter((e) => e.t === 'run-created').length, 1);

    // ---- The results ----
    const { rows } = await second.api.get<RowsResponse>('/api/rows?limit=100');
    for (const { key, result } of rows) {
      const expected = sheetRow(key.row);
      assert.equal(result!.status, expected.status, `row ${key.row} "${key.keyword}": ${result!.notes.join('; ')}`);
      assert.equal(result!.rank, expected.rank, `row ${key.row}`);
      if (expected.status === 'FOUND') assert.equal(result!.rankSource, 'extension', `row ${key.row}`);
    }

    // The screenshots show the extension's numbers: the badges were there when each was taken.
    const shots = new Map(
      (await readFile(profile.shots, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { file: string; badges: (string | null)[] })
        .map((shot) => [path.resolve(shot.file), shot.badges]),
    );
    for (const { key, result } of rows) {
      if (sheetRow(key.row).status === 'SKIPPED') continue;
      const pictured = result!.pages.filter((page) => page.screenshot);
      assert.ok(pictured.length > 0, `row ${key.row} has a screenshot`);
      for (const page of pictured) {
        const file = path.join(runFolder, page.screenshot!);
        assert.ok(await exists(file), file);
        const badges = shots.get(path.resolve(file))!;
        assert.equal(badges.length > 0, page.kind === 'results', `row ${key.row} page ${page.page}`);
        assert.ok(
          badges.every((badge) => /^\d+$/.test(badge ?? '')),
          `row ${key.row} page ${page.page}: every result has a data-rank badge, got ${JSON.stringify(badges)}`,
        );
      }
      if (result!.match) {
        const decisive = pictured.find((page) => page.page === result!.match!.page)!;
        assert.ok(shots.get(path.resolve(runFolder, decisive.screenshot!))!.includes(String(result!.rank)));
      }
    }

    // The filled workbook.
    const output = new ExcelJS.Workbook();
    await output.xlsx.readFile(path.join(runFolder, 'keywords.ranked.xlsx'));
    const sheet = output.getWorksheet('Keywords')!;
    const headers = new Map<string, number>();
    sheet.getRow(1).eachCell((cell, column) => headers.set(cell.text, column));
    assert.deepEqual(
      [...headers.keys()],
      [
        'Keyword',
        'URL',
        'Ranking',
        'Comment',
        'RC Status',
        'RC Page',
        'RC Position on page',
        'RC Result URL',
        'RC Result title',
        'RC Checked at',
        'RC Screenshot',
        'RC Rank source',
        'RC Notes',
      ],
    );
    for (const row of rowNumbers) {
      const expected = sheetRow(row);
      const cell = (header: string) => sheet.getRow(row).getCell(headers.get(header)!);
      const ranking = expected.status === 'FOUND' ? expected.rank : expected.status === 'SKIPPED' ? null : '>20';
      assert.equal(cell('Ranking').value, ranking, `ranking of row ${row}`);
      assert.equal(cell('RC Status').value, expected.status, `status of row ${row}`);
      assert.equal(cell('Comment').value, `kept ${row}`);
      if (expected.status === 'FOUND') {
        assert.equal(cell('RC Rank source').value, 'extension');
        assert.match(cell('RC Screenshot').text, /\.jpg/);
      }
    }

    // One captcha, in the metrics of both sessions together.
    const metrics = await second.api.get<MetricsResponse>('/api/metrics');
    assert.equal(metrics.run.captchas, 1);
    assert.deepEqual(metrics.run.outcomes, { FOUND: 19, NOT_IN_TOP_20: 9, FAILED: 0, SKIPPED: 2 });

    // The session that ended is a line of history.csv.
    const historyFile = path.join(profile.appDir, 'history.csv');
    const history = await until('history.csv', () => readFile(historyFile, 'utf8').catch(() => ''));
    assert.equal(history.trim().split('\n').length, 2, history);

    assert.equal(sha256(await readFile(inputFile)), sha256(input), 'the input file is unchanged');
    assert.match(await readFile(path.join(runFolder, 'rankcheck.log'), 'utf8'), /row 12 .* found at 4/);

    // Quit from the window: the process ends by itself and leaves no lock.
    await second.api.post('/api/quit');
    assert.equal(await second.exited, 0, second.output());
    assert.equal(await exists(path.join(profile.appDir, 'rankcheck.lock')), false);
    await until('the browsers to end', () => !second.browserPids.some(alive), 15_000);
  });

  test('the downloadable template, filled in and loaded again, runs and comes back filled', async () => {
    const profile = await makeProfile();
    cleanups.push(profile.remove);
    const app = await startAppProcess(profile);
    apps.push(app);

    // The person downloads the template, types over nothing in row 2 (the example) and adds two rows.
    const template = await app.api.download('/api/workbook/template');
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(template as unknown as ArrayBuffer);
    const sheet = workbook.getWorksheet('Keywords')!;
    sheet.addRow(['found-p1 #3', 'https://www.example.com/landing']);
    sheet.addRow(['not-found #4', 'example.com']);
    const filled = new Uint8Array(await workbook.xlsx.writeBuffer());

    const uploaded = await app.api.upload<WorkbookUploadResponse>('rankcheck-template.xlsx', filled);
    assert.deepEqual(uploaded.info.warnings, []);
    assert.deepEqual(uploaded.info.detected.Keywords, { headerRow: 1, keyword: 'A', url: 'B', ranking: 'C' });
    await app.api.post('/api/run', {
      uploadId: uploaded.uploadId,
      sheet: 'Keywords',
      columns: { keyword: 'A', url: 'B', ranking: 'C', headerRow: 1 },
      mode: 'new',
    });
    const runFolder = (await app.api.get<StateResponse>('/api/state')).run!.folder;
    assert.deepEqual(await app.api.post<ActionResponse>('/api/run/start'), { ok: true });
    await until(
      'the run to finish',
      async () => (await app.api.get<StateResponse>('/api/state')).phase === 'finished',
      180_000,
      250,
    );
    const { rows } = await app.api.get<RowsResponse>('/api/rows?limit=10');
    assert.deepEqual(
      rows.map(({ key, result }) => [key.row, result!.status, result!.rank, result!.skip ?? null]),
      [
        [2, 'SKIPPED', null, 'invalid-url'],
        [3, 'FOUND', 4, null],
        [4, 'NOT_IN_TOP_20', null, null],
      ],
    );
    await until('the final save', async () =>
      (await readJournal(runFolder)).some((e) => e.t === 'workbook-saved' && e.rows === 3),
    );
    const output = new ExcelJS.Workbook();
    await output.xlsx.readFile(path.join(runFolder, 'rankcheck-template.ranked.xlsx'));
    const out = output.getWorksheet('Keywords')!;
    assert.deepEqual(
      [2, 3, 4].map((row) => out.getRow(row).getCell(3).value),
      [null, 4, '>20'],
    );
    await app.api.post('/api/quit');
    assert.equal(await app.exited, 0, app.output());
  });

  test('quitting in the middle of a run saves the workbook and the history line', async () => {
    const profile = await makeProfile();
    cleanups.push(profile.remove);
    const app = await startAppProcess(profile);
    apps.push(app);
    const input = await inputWorkbook();
    const uploaded = await app.api.upload<WorkbookUploadResponse>('keywords.xlsx', input);
    await app.api.post('/api/run', {
      uploadId: uploaded.uploadId,
      sheet: 'Keywords',
      columns: { keyword: 'A', url: 'B', ranking: 'C', headerRow: 1 },
      mode: 'new',
    });
    const runFolder = (await app.api.get<StateResponse>('/api/state')).run!.folder;
    await app.api.post('/api/run/start');
    await until('two finished rows', async () => finishedRows(await readJournal(runFolder)).length >= 2, 180_000);

    await app.api.post('/api/quit');
    assert.equal(await app.exited, 0, app.output());
    const events = await readJournal(runFolder);
    const saved = events.findLast((e) => e.t === 'workbook-saved')!;
    assert.equal(saved.rows, finishedRows(events).length, 'every finished row is in the workbook');
    assert.ok(await exists(path.join(runFolder, 'keywords.ranked.xlsx')));
    const history = await readFile(path.join(profile.appDir, 'history.csv'), 'utf8');
    assert.equal(history.trim().split('\n').length, 2, history);
    assert.equal(await exists(path.join(profile.appDir, 'rankcheck.lock')), false);
    await until('the browsers to end', () => !app.browserPids.some(alive), 15_000);
  });

  // Issue #16: the console used to print 127.0.0.1:<port>, the one address that cannot open rankcheck.
  test('with the window open, the console names no address and says how to come back', async () => {
    const profile = await makeProfile({ window: true });
    cleanups.push(profile.remove);
    const child = spawn(process.execPath, [main], {
      env: { ...process.env, LOCALAPPDATA: profile.localAppData },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (data) => (output += data));
    child.stderr.on('data', (data) => (output += data));
    const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve(code ?? signal)));
    try {
      await until('the note about the window', () => /bring it back/.test(output) && output);
      assert.match(output, /double-click "Start rankcheck"/);
      assert.match(output, /listening on port \d+/);
      assert.doesNotMatch(output, /127\.0\.0\.1|localhost|http:/, output);
      assert.doesNotMatch(await readFile(path.join(profile.appDir, 'logs', 'rankcheck.log'), 'utf8'), /127\.0\.0\.1/);
      // The window really is open, at the address with the token.
      const lock = JSON.parse(await readFile(path.join(profile.appDir, 'rankcheck.lock'), 'utf8'));
      const api = apiOf(lock.port, lock.token);
      assert.equal((await api.get<StateResponse>('/api/state')).run, null);
    } finally {
      if (process.platform === 'win32') child.kill('SIGKILL');
      else child.kill('SIGTERM');
      await Promise.race([exited, delay(30_000)]);
      child.kill('SIGKILL');
    }
  });

  test('node src/main.ts serves the window, passes the setup check and runs once at a time', async () => {
    const profile = await makeProfile();
    cleanups.push(profile.remove);
    const start = () => {
      const child = spawn(process.execPath, [main], {
        env: { ...process.env, LOCALAPPDATA: profile.localAppData },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let output = '';
      child.stdout.on('data', (data) => (output += data));
      child.stderr.on('data', (data) => (output += data));
      const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve(code ?? signal)));
      return { child, exited, output: () => output };
    };
    const first = start();
    try {
      // With no window to open (ui.open_window = false), the address is printed.
      const url = await until('the address', () => /http:\/\/127\.0\.0\.1:\d+\/#[\w-]+/.exec(first.output())?.[0]);
      const { port, hash } = new URL(url);
      const api = apiOf(Number(port), hash.slice(1));
      assert.match(await (await fetch(url)).text(), /<title>rankcheck<\/title>/);
      const preflight = await api.get<PreflightResponse>('/api/preflight');
      assert.deepEqual(
        preflight.filter((check) => !check.ok),
        [],
      );
      const lock = path.join(profile.appDir, 'rankcheck.lock');
      assert.equal(JSON.parse(await readFile(lock, 'utf8')).port, Number(port));

      const second = start();
      assert.equal(await second.exited, 0, second.output());
      assert.match(second.output(), /already running/);

      // Windows has no signal to send a process; there the window's Quit is the way to end it.
      if (process.platform === 'win32') await api.post('/api/quit');
      else first.child.kill('SIGTERM');
      assert.equal(await first.exited, 0, first.output());
      assert.equal(await exists(lock), false);
      assert.match(await readFile(path.join(profile.appDir, 'logs', 'rankcheck.log'), 'utf8'), /listening/);
    } finally {
      first.child.kill('SIGKILL');
      await delay(0);
    }
  });
});
