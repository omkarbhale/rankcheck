import assert from 'node:assert/strict';
import { closeSync, constants, mkdtempSync, openSync, readdirSync, readFileSync, rmdirSync } from 'node:fs';
import { unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { inflateRawSync } from 'node:zlib';
import ExcelJS from 'exceljs';
import { type ColumnMap, type Config, type RowResult, WorkbookLockedError } from '../contracts/index.ts';
import { skipReason } from '../engine/row.ts';
import { loadWorkbook } from './exceljs-fixes.ts';
import { createWorkbookIO, workbookIO } from './index.ts';

const fixture = (name: string): Buffer =>
  readFileSync(fileURLToPath(new URL(`../../test/fixtures/workbooks/${name}`, import.meta.url)));

const input: Config['input'] = {
  sheet: '',
  header_row: 1,
  keyword_column: '',
  url_column: '',
  ranking_column: '',
  skip_rows_with_ranking: false,
};
const output: Config['output'] = {
  dir: '',
  column_prefix: 'RC ',
  added_columns: [
    'status',
    'page',
    'position',
    'result_url',
    'result_title',
    'checked_at',
    'screenshot',
    'rank_source',
    'notes',
  ],
  not_found_value: '>20',
  failed_value: '',
  save_every_rows: 10,
  save_every_s: 60,
};
const columns: ColumnMap = { keyword: 'A', url: 'B', ranking: 'C', headerRow: 1 };

/** A scratch directory whose files are removed one by one after the test. */
function scratch(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'rankcheck-wp2-'));
  t.after(() => {
    for (const name of readdirSync(dir)) unlinkSync(join(dir, name));
    rmdirSync(dir);
  });
  return dir;
}

const checkedAt = new Date(2026, 11, 5, 9, 41, 7).toISOString(); // 09:41:07 local time

const page = (n: 1 | 2, screenshot: string | null, notes: string[] = []): RowResult['pages'][number] => ({
  page: n,
  serpUrl: 'https://www.google.com/search?q=x',
  loadedAt: checkedAt,
  loadMs: 900,
  kind: 'results',
  numberedCount: 10,
  extensionActive: true,
  screenshot,
  notes,
});

function result(
  row: number,
  status: RowResult['status'],
  more: Partial<RowResult> = {},
  sheet = 'Keywords',
): RowResult {
  return {
    key: { sheet, row, keyword: `keyword ${row}`, domain: 'example.com' },
    status,
    rank: null,
    rankSource: null,
    match: null,
    pages: [],
    checkedAt: null,
    attempt: 1,
    notes: [],
    ...more,
  };
}

const found = (row: number, rank: number, sheet?: string): RowResult =>
  result(
    row,
    'FOUND',
    {
      rank,
      rankSource: 'extension',
      match: {
        page: 2,
        positionOnPage: 4,
        builtinRank: rank,
        extensionRank: rank,
        extensionHighlightRank: rank,
        shownUrl: 'https://www.example.com › shoes',
        title: '=Shoes & "boots" <sale>',
      },
      pages: [page(1, 'screenshots/0002-p1-a.jpg'), page(2, 'screenshots\\0002-p2-a.jpg', ['corrected-query: a'])],
      checkedAt,
    },
    sheet,
  );

async function open(path: string | Buffer): Promise<ExcelJS.Workbook> {
  return loadWorkbook(typeof path === 'string' ? readFileSync(path) : path);
}

/** Every cell that holds a value or a style, by address. */
function cells(sheet: ExcelJS.Worksheet): Map<string, { value: ExcelJS.CellValue; style: object }> {
  const all = new Map<string, { value: ExcelJS.CellValue; style: object }>();
  sheet.eachRow({ includeEmpty: true }, (row) => {
    row.eachCell({ includeEmpty: true }, (cell) => {
      const { value, style } = cell;
      if (value !== null || Object.keys(style).length > 0) all.set(cell.address, { value, style });
    });
  });
  return all;
}

function layout(sheet: ExcelJS.Worksheet, columnCount: number): unknown {
  const model = sheet as unknown as { dataValidations: { model: object }; conditionalFormattings: object };
  return {
    widths: Array.from({ length: columnCount }, (_, i) => sheet.getColumn(i + 1).width),
    heights: Array.from({ length: sheet.rowCount }, (_, i) => sheet.getRow(i + 1).height),
    views: sheet.views,
    autoFilter: sheet.autoFilter,
    validations: model.dataValidations.model,
    conditional: model.conditionalFormattings,
    merges: (sheet.model as { merges?: string[] }).merges,
  };
}

/** The text of one entry of an .xlsx, read without exceljs. */
function part(path: string, name: string): string {
  const zip = readFileSync(path);
  let end = zip.length - 22;
  while (zip.readUInt32LE(end) !== 0x06054b50) end--;
  for (let at = zip.readUInt32LE(end + 16); at < end;) {
    const nameLength = zip.readUInt16LE(at + 28);
    if (zip.toString('utf8', at + 46, at + 46 + nameLength) === name) {
      const local = zip.readUInt32LE(at + 42);
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      const data = zip.subarray(start, start + zip.readUInt32LE(at + 20));
      return (zip.readUInt16LE(at + 10) === 0 ? data : inflateRawSync(data)).toString('utf8');
    }
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  throw new Error(`no ${name} in ${path}`);
}

test('inspect detects the mixed-case Keyword / URL / Ranking header', async () => {
  const info = await workbookIO.inspect(fixture('formatted.xlsx'), 'formatted.xlsx');
  assert.deepEqual(info.sheets, ['Keywords', 'Read me']);
  assert.deepEqual(info.detected['Keywords'], { keyword: 'A', url: 'B', ranking: 'C', headerRow: 1 });
  assert.deepEqual(info.detected['Read me'], { ranking: null, headerRow: 1 });
  assert.deepEqual(info.rowCount, { Keywords: 6, 'Read me': 0 });
  assert.deepEqual(info.warnings, []);
});

test('inspect accepts other header names', async () => {
  const info = await workbookIO.inspect(fixture('no-ranking.xlsx'), 'no-ranking.xlsx');
  assert.deepEqual(info.detected['Sheet1'], { keyword: 'A', url: 'B', ranking: null, headerRow: 1 });
  assert.equal(info.rowCount['Sheet1'], 2);
});

test('inspect lets the configured header row and columns win', async () => {
  const bytes = fixture('formatted.xlsx');
  const byHeader = await workbookIO.inspect(bytes, 'f.xlsx', { ...input, ranking_column: 'SCORE', url_column: 'd' });
  assert.deepEqual(byHeader.detected['Keywords'], { keyword: 'A', url: 'D', ranking: 'E', headerRow: 1 });

  const missing = await workbookIO.inspect(bytes, 'f.xlsx', { ...input, keyword_column: 'Phrase' });
  assert.equal(missing.detected['Keywords']?.keyword, undefined);
  assert.match(missing.warnings.join('\n'), /no column "Phrase" \(input\.keyword_column\) in row 1/);

  const second = await workbookIO.inspect(fixture('warnings.xlsm'), 'w.xlsm', { ...input, header_row: 2 });
  assert.deepEqual(second.detected['Sheet1'], { keyword: 'A', url: 'B', ranking: 'C', headerRow: 2 });
});

test('inspect warns about charts, pivot tables, macros and merged mapped cells', async () => {
  const info = await workbookIO.inspect(fixture('warnings.xlsm'), 'warnings.xlsm', { ...input, header_row: 2 });
  assert.deepEqual(info.warnings, [
    'Charts will not be kept in the filled copy',
    'Pivot tables will not be kept in the filled copy',
    'Macros will not be kept in the filled copy',
    'Sheet "Sheet1": merged cells in the keyword column A (A3:A4)',
  ]);
});

test('inspect rejects a file that is not an .xlsx workbook', async () => {
  await assert.rejects(workbookIO.inspect(Buffer.from('Keyword,URL\n'), 'list.csv'), /list\.csv is not an \.xlsx/);
});

test('readRows trims keywords, parses domains and leaves rows to skip recognisable', async () => {
  const rows = await workbookIO.readRows(fixture('formatted.xlsx'), 'Keywords', columns, input);
  assert.deepEqual(
    rows.map((r) => [r.key.row, r.key.keyword, r.key.domain, r.existingRanking]),
    [
      [2, 'trail running shoes', 'example.com', null],
      [3, 'road running shoes', 'example.com', 7],
      [4, 'running socks', 'example.com', null],
      [5, '', 'example.com', null],
      [6, 'no address', null, null],
      [7, 'running shorts', 'shop.example.com', '>20'],
    ],
  );
  assert.equal(rows[0]?.url, 'https://www.Example.com/shoes/trail');
  assert.equal(rows[0]?.key.sheet, 'Keywords');

  // The engine's rule, applied to these rows.
  const cfg = (skip_rows_with_ranking: boolean) => ({ input: { ...input, skip_rows_with_ranking } }) as Config;
  const skips = (skip: boolean) => rows.flatMap((r) => skipReason(r, cfg(skip)) ?? []);
  assert.deepEqual(skips(false), ['empty-keyword', 'invalid-url']);
  assert.deepEqual(skips(true), ['has-ranking', 'empty-keyword', 'invalid-url', 'has-ranking']);
});

test('readRows rejects an unknown sheet or column', async () => {
  const bytes = fixture('formatted.xlsx');
  await assert.rejects(workbookIO.readRows(bytes, 'Nope', columns, input), /no sheet "Nope"/);
  await assert.rejects(workbookIO.readRows(bytes, 'Keywords', { ...columns, url: '2' }, input), /not a column letter/);
});

test('writeFilled changes only the expected cells and keeps the formatting', async (t) => {
  const bytes = fixture('formatted.xlsx');
  const before = Buffer.from(bytes);
  const out = join(scratch(t), 'formatted.ranked.xlsx');
  const results = [
    found(2, 14),
    result(3, 'NOT_IN_TOP_20', {
      pages: [page(1, 'screenshots/0003-p1-b.jpg'), page(2, 'screenshots/0003-p2-b.jpg')],
      checkedAt,
    }),
    result(4, 'FAILED', { failure: 'captcha-timeout', notes: ['gave up'] }),
    result(5, 'SKIPPED', { skip: 'empty-keyword' }),
    result(2, 'FOUND', { rank: 99 }, 'Another sheet'),
  ];
  await workbookIO.writeFilled(bytes, 'Keywords', columns, results, output, out);
  assert.deepEqual(bytes, before, 'the input bytes are not touched');
  assert.deepEqual(readdirSync(join(out, '..')), ['formatted.ranked.xlsx'], 'no temporary file is left');

  const [original, filled] = [(await open(bytes)).worksheets, (await open(out)).worksheets];
  const was = cells(original[0]!);
  const now = cells(filled[0]!);
  const changed = [...new Set([...was.keys(), ...now.keys()])]
    .filter((a) => !isDeepStrictEqual(was.get(a), now.get(a)))
    .sort();
  const expected = [
    'C2',
    'C3',
    ...['F', 'G', 'H', 'I', 'J', 'K', 'L', 'M', 'N'].map((column) => `${column}1`),
    ...['F2', 'G2', 'H2', 'I2', 'J2', 'K2', 'L2', 'M2', 'N2'],
    ...['F3', 'K3', 'L3'],
    ...['F4', 'N4'],
    ...['F5', 'N5'],
  ].sort();
  assert.deepEqual(changed, expected);
  assert.deepEqual(layout(filled[0]!, 5), layout(original[0]!, 5));
  assert.deepEqual(cells(filled[1]!), cells(original[1]!));

  const sheet = filled[0]!;
  const row = (n: number): unknown[] => 'CFGHIJKLMN'.split('').map((column) => sheet.getCell(`${column}${n}`).value);
  assert.deepEqual(row(1), [
    'Ranking',
    'RC Status',
    'RC Page',
    'RC Position on page',
    'RC Result URL',
    'RC Result title',
    'RC Checked at',
    'RC Screenshot',
    'RC Rank source',
    'RC Notes',
  ]);
  assert.deepEqual(row(2), [
    14,
    'FOUND',
    2,
    4,
    'https://www.example.com › shoes',
    '=Shoes & "boots" <sale>',
    '2026-12-05 09:41:07',
    { text: 'screenshots/0002-p2-a.jpg', hyperlink: 'screenshots/0002-p2-a.jpg' },
    'extension',
    'corrected-query: a',
  ]);
  assert.deepEqual(row(3), [
    '>20',
    'NOT_IN_TOP_20',
    null,
    null,
    null,
    null,
    '2026-12-05 09:41:07',
    'screenshots/0003-p1-b.jpg;screenshots/0003-p2-b.jpg',
    null,
    null,
  ]);
  assert.equal(sheet.getCell('C4').value, null);
  assert.equal(sheet.getCell('N4').value, 'captcha-timeout; gave up');
  assert.equal(sheet.getCell('N5').value, 'empty-keyword');
  for (const column of 'FGHIJKLMN') {
    assert.deepEqual(sheet.getCell(`${column}1`).style, sheet.getCell('C1').style, `header style of ${column}`);
    assert.ok(sheet.getColumn(column).width! > 8, `width of ${column}`);
  }

  // Checked in the XML itself, in case exceljs misreads and miswrites alike.
  const xml = part(out, 'xl/worksheets/sheet1.xml');
  assert.match(xml, /<pane ySplit="1" topLeftCell="A2" [^>]*state="frozen"/);
  assert.match(xml, /<autoFilter ref="A1:E7"/);
  assert.deepEqual([...xml.matchAll(/<dataValidation [^>]*sqref="([^"]+)"/g)].map((m) => m[1]).sort(), [
    'C2:C801',
    'D2:D1048576',
  ]);
  assert.match(part(out, 'xl/worksheets/_rels/sheet1.xml.rels'), /Target="screenshots\/0002-p2-a\.jpg"/);
});

test('writeFilled adds a Ranking column to a sheet without one', async (t) => {
  const out = join(scratch(t), 'out.xlsx');
  const map: ColumnMap = { keyword: 'A', url: 'B', ranking: null, headerRow: 1 };
  const results = [found(2, 3, 'Sheet1'), result(3, 'NOT_IN_TOP_20', {}, 'Sheet1')];
  const cfg: Config['output'] = { ...output, column_prefix: 'X ', added_columns: ['notes', 'status'] };
  await workbookIO.writeFilled(fixture('no-ranking.xlsx'), 'Sheet1', map, results, cfg, out);

  const sheet = (await open(out)).worksheets[0]!;
  assert.deepEqual(sheet.getRow(1).values, [, 'Search Term', 'Target URL', 'Ranking', 'X Notes', 'X Status']);
  assert.deepEqual(sheet.getCell('C1').style, sheet.getCell('A1').style);
  assert.equal(sheet.getCell('C2').value, 3);
  assert.equal(sheet.getCell('C3').value, '>20');
  assert.equal(sheet.getCell('E3').value, 'NOT_IN_TOP_20');
});

test('writeFilled writes failed_value, but never over a ranking that caused a skip', async (t) => {
  const out = join(scratch(t), 'out.xlsx');
  const results = [
    result(3, 'SKIPPED', { skip: 'has-ranking' }),
    result(4, 'FAILED', { failure: 'hard-block', pages: [page(1, 'screenshots/0004-p1-c.jpg')] }),
    result(6, 'SKIPPED', { skip: 'invalid-url' }),
  ];
  const cfg = { ...output, failed_value: 'ERR' };
  await workbookIO.writeFilled(fixture('formatted.xlsx'), 'Keywords', columns, results, cfg, out);

  const sheet = (await open(out)).worksheets[0]!;
  assert.deepEqual(
    [3, 4, 6].map((n) => sheet.getCell(`C${n}`).value),
    [7, 'ERR', 'ERR'],
  );
  assert.equal((sheet.getCell('L4').value as ExcelJS.CellHyperlinkValue).hyperlink, 'screenshots/0004-p1-c.jpg');
});

test('writeFilled keeps an Excel table intact and can overwrite filled-down formulas', async (t) => {
  const out = join(scratch(t), 'out.xlsx');
  await workbookIO.writeFilled(fixture('table.xlsx'), 'Sheet1', columns, [found(2, 11, 'Sheet1')], output, out);

  const xml = part(out, 'xl/tables/table1.xml');
  assert.match(xml, /ref="A1:C4"/);
  assert.match(xml, /headerRowCount="1"/);
  assert.equal(xml.match(/hiddenButton="0"/g)?.length, 3);
  assert.match(part(out, 'xl/worksheets/sheet1.xml'), /<tablePart /);

  const sheet = (await open(out)).worksheets[0]!;
  assert.equal(sheet.getCell('C2').value, 11);
  assert.equal(sheet.getCell('C3').formula, 'ROW()');
  assert.equal(sheet.getCell('C4').formula, 'ROW()');
});

test('writeFilled leaves the lower rows of a merged ranking cell alone', async (t) => {
  const dir = scratch(t);
  const source = new ExcelJS.Workbook();
  const ws = source.addWorksheet('Sheet1');
  ws.addRows([
    ['Keyword', 'URL', 'Ranking'],
    ['a', 'example.com'],
    ['b', 'example.com'],
  ]);
  ws.mergeCells('C2:C3');
  const bytes = new Uint8Array(await source.xlsx.writeBuffer());
  const out = join(dir, 'out.xlsx');
  const results = [found(2, 5, 'Sheet1'), found(3, 9, 'Sheet1')];
  await workbookIO.writeFilled(bytes, 'Sheet1', columns, results, output, out);

  assert.equal((await open(out)).worksheets[0]!.getCell('C2').value, 5);
});

test('writeFilled writes 800 rows in under 3 s', async (t) => {
  const source = new ExcelJS.Workbook();
  const ws = source.addWorksheet('Keywords');
  ws.addRow(['Keyword', 'URL', 'Ranking']);
  for (let i = 0; i < 800; i++) ws.addRow([`keyword ${i}`, 'https://example.com/', null]);
  const bytes = new Uint8Array(await source.xlsx.writeBuffer());
  const out = join(scratch(t), 'big.xlsx');
  const results = Array.from({ length: 800 }, (_, i) => found(i + 2, (i % 20) + 1));

  const started = performance.now();
  await workbookIO.writeFilled(bytes, 'Keywords', columns, results, output, out);
  const ms = performance.now() - started;
  t.diagnostic(`800 rows written in ${Math.round(ms)} ms`);
  assert.ok(ms < 3000, `took ${Math.round(ms)} ms`);
  assert.equal((await open(out)).worksheets[0]!.getCell('C801').value, 20);
});

test('writeFilled reports a locked target as WorkbookLockedError and keeps the old file', async (t) => {
  const dir = scratch(t);
  const out = join(dir, 'out.xlsx');
  writeFileSync(out, 'previous save');
  const failing = (code: string) =>
    createWorkbookIO({
      rename: async () => {
        throw Object.assign(new Error(code), { code });
      },
    }).writeFilled(fixture('formatted.xlsx'), 'Keywords', columns, [], output, out);

  for (const code of ['EBUSY', 'EPERM']) {
    await assert.rejects(failing(code), (error) => {
      assert.ok(error instanceof WorkbookLockedError);
      assert.equal(error.path, out);
      assert.equal((error.cause as NodeJS.ErrnoException).code, code);
      return true;
    });
  }
  await assert.rejects(failing('ENOSPC'), { code: 'ENOSPC' });
  assert.deepEqual(readdirSync(dir), ['out.xlsx']);
  assert.equal(readFileSync(out, 'utf8'), 'previous save');
});

test(
  'writeFilled raises WorkbookLockedError while another handle holds the target',
  { skip: process.platform !== 'win32' && 'only Windows locks open files' },
  async (t) => {
    const out = join(scratch(t), 'out.xlsx');
    writeFileSync(out, 'previous save');
    const UV_FS_O_EXLOCK = 0x10000000; // libuv: open with no sharing, as Excel does
    const handle = openSync(out, constants.O_RDONLY | UV_FS_O_EXLOCK);
    try {
      await assert.rejects(
        workbookIO.writeFilled(fixture('formatted.xlsx'), 'Keywords', columns, [], output, out),
        WorkbookLockedError,
      );
    } finally {
      closeSync(handle);
    }
  },
);

// ---- The template and the guide ----

const { buildTemplate, workbookGuide, TEMPLATE_FILE_NAME } = await import('./template.ts');
const { SYNONYMS } = await import('./columns.ts');

test('the template loads as is: its headers are found, its example row is skipped, and it fills', async (t) => {
  const bytes = await buildTemplate(input);
  const info = await workbookIO.inspect(bytes, TEMPLATE_FILE_NAME, input);
  assert.deepEqual(info.sheets, ['Keywords']);
  assert.deepEqual(info.warnings, []);
  assert.deepEqual(info.detected.Keywords, { headerRow: 1, keyword: 'A', url: 'B', ranking: 'C' });

  const rows = await workbookIO.readRows(bytes, 'Keywords', columns, input);
  assert.equal(rows.length, 1);
  assert.equal(skipReason(rows[0]!, { input } as Config), 'invalid-url');

  const out = join(scratch(t), 'template.ranked.xlsx');
  await workbookIO.writeFilled(bytes, 'Keywords', columns, [], output, out);
  const written = await loadWorkbook(readFileSync(out));
  assert.equal(written.getWorksheet('Keywords')!.getCell('C1').value, 'Ranking');
});

test('the template follows the settings: header row, header text and column letters', async () => {
  const custom: Config['input'] = {
    ...input,
    header_row: 3,
    keyword_column: 'Search phrase',
    url_column: 'A',
    ranking_column: '',
  };
  const bytes = await buildTemplate(custom);
  const info = await workbookIO.inspect(bytes, 'custom.xlsx', custom);
  assert.deepEqual(info.warnings, []);
  assert.deepEqual(info.detected.Keywords, { headerRow: 3, keyword: 'B', url: 'A', ranking: 'C' });
  const rows = await workbookIO.readRows(bytes, 'Keywords', info.detected.Keywords as ColumnMap, custom);
  assert.deepEqual(
    rows.map((r) => r.key.row),
    [4],
  );
});

test('the guide lists the header names the detection accepts, and the template names are among them', async () => {
  const guide = workbookGuide({ ...input, header_row: 2, keyword_column: 'Term', skip_rows_with_ranking: true });
  assert.equal(guide.headerRow, 2);
  assert.equal(guide.skipRowsWithRanking, true);
  assert.deepEqual(
    guide.columns.map((c) => [c.field, c.names, c.configured]),
    [
      ['keyword', [...SYNONYMS.keyword], 'Term'],
      ['url', [...SYNONYMS.url], ''],
      ['ranking', [...SYNONYMS.ranking], ''],
    ],
  );
  // Every header the guide lists is really accepted.
  for (const { field, names } of guide.columns) {
    for (const name of names) {
      const workbook = new ExcelJS.Workbook();
      const sheet = workbook.addWorksheet('S');
      sheet.addRow(
        field === 'keyword' ? [name, 'url'] : field === 'url' ? ['keyword', name] : ['keyword', 'url', name],
      );
      const bytes = new Uint8Array(await workbook.xlsx.writeBuffer());
      const { detected } = await workbookIO.inspect(bytes, 'names.xlsx', input);
      assert.ok(detected.S![field], `${name.toUpperCase()} is accepted as the ${field} header`);
    }
  }
});

test('a sheet without a keyword or URL column says what was looked for', async () => {
  const workbook = new ExcelJS.Workbook();
  workbook.addWorksheet('Sheet1').addRow(['Product', 'Price']);
  const bytes = new Uint8Array(await workbook.xlsx.writeBuffer());
  const info = await workbookIO.inspect(bytes, 'prices.xlsx', input);
  assert.deepEqual(info.warnings, [
    'Sheet "Sheet1": no keyword column found in row 1. Expected a header such as "keyword", "query", "search term", or enter the column letter below',
    'Sheet "Sheet1": no URL column found in row 1. Expected a header such as "url", "link", "page", "website", or enter the column letter below',
  ]);
});

test('the refusal of a wrong file says what is expected', async () => {
  await assert.rejects(
    workbookIO.inspect(Buffer.from('Keyword,URL\n'), 'list.csv', input),
    /list\.csv is not an \.xlsx workbook.*Save As.*Keyword and a URL column/s,
  );
});
