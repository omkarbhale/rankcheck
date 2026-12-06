// Inspecting a workbook and reading its rows.
import type ExcelJS from 'exceljs';
import type { ColumnMap, Config, InputRow, WorkbookInfo } from '../contracts/index.ts';
import { domainOf } from '../serp/match.ts';
import { cellText, columnNumber } from './cells.ts';
import { detectColumns, SYNONYMS } from './columns.ts';
import { loadWorkbook } from './exceljs-fixes.ts';
import { lostContentWarnings, zipEntryNames } from './package-parts.ts';

export function sheetNamed(workbook: ExcelJS.Workbook, name: string): ExcelJS.Worksheet {
  const sheet = workbook.worksheets.find((s) => s.name === name);
  if (!sheet) throw new Error(`the workbook has no sheet "${name}"`);
  return sheet;
}

export function mappedColumn(letters: string): number {
  const column = columnNumber(letters);
  if (column === null) throw new Error(`"${letters}" is not a column letter`);
  return column;
}

/**
 * Rows below the header that hold something in one of the columns, or anywhere when no column
 * is given. Rows that are only formatted do not count.
 */
function dataRows(sheet: ExcelJS.Worksheet, headerRow: number, columns: number[]): ExcelJS.Row[] {
  const rows: ExcelJS.Row[] = [];
  const filled = (cell: ExcelJS.Cell): boolean => cellText(cell.value).trim() !== '';
  sheet.eachRow((row, number) => {
    if (number <= headerRow) return;
    let any = columns.some((column) => filled(row.getCell(column)));
    if (columns.length === 0) row.eachCell((cell) => (any ||= filled(cell)));
    if (any) rows.push(row);
  });
  return rows;
}

function mergeWarnings(sheet: ExcelJS.Worksheet, map: Partial<ColumnMap>, headerRow: number): string[] {
  const merges = ((sheet.model as { merges?: string[] }).merges ?? []).map((range) => {
    const [from, to] = range.split(':').map((address) => sheet.getCell(address));
    return { range, left: Number(from?.col), right: Number(to?.col), bottom: Number(to?.row) };
  });
  const warnings: string[] = [];
  for (const field of ['keyword', 'url', 'ranking'] as const) {
    const letters = map[field];
    if (!letters) continue;
    const column = mappedColumn(letters);
    const ranges = merges.filter((m) => m.left <= column && column <= m.right && m.bottom >= headerRow);
    if (ranges.length === 0) continue;
    const listed = ranges.slice(0, 3).map((m) => m.range);
    if (ranges.length > listed.length) listed.push('…');
    warnings.push(`Sheet "${sheet.name}": merged cells in the ${field} column ${letters} (${listed.join(', ')})`);
  }
  return warnings;
}

/**
 * Says what was looked for when no sheet of the workbook has a keyword or a URL column. A workbook with one such
 * sheet and a "Read me" sheet is fine, so a single sheet without them is not worth a warning.
 */
function missingWarnings(info: WorkbookInfo, headerRow: number, cfg?: Config['input']): string[] {
  const warnings: string[] = [];
  const maps = Object.values(info.detected);
  for (const field of ['keyword', 'url'] as const) {
    // A configured column that is absent already has its own warning.
    if (maps.some((map) => map[field] !== undefined) || cfg?.[`${field}_column`].trim()) continue;
    const names = SYNONYMS[field].map((name) => `"${name}"`).join(', ');
    const where = info.sheets.length === 1 ? `Sheet "${info.sheets[0]}"` : 'No sheet';
    warnings.push(
      `${where}: no ${field === 'url' ? 'URL' : field} column found in row ${headerRow}. ` +
        `Expected a header such as ${names}, or enter the column letter below`,
    );
  }
  return warnings;
}

export async function inspect(bytes: Uint8Array, fileName: string, cfg?: Config['input']): Promise<WorkbookInfo> {
  const entries = zipEntryNames(bytes);
  if (!entries?.includes('xl/workbook.xml')) {
    throw new Error(
      `${fileName} is not an .xlsx workbook (or it is password-protected). rankcheck reads Excel .xlsx files only: ` +
        'in Excel use Save As > Excel Workbook (.xlsx), and remove any password. ' +
        'The sheet needs a header row with a Keyword and a URL column (and optionally Ranking); ' +
        'the template on the Run screen shows the shape.',
    );
  }
  const workbook = await loadWorkbook(bytes);
  const info: WorkbookInfo = {
    sheets: [],
    detected: {},
    rowCount: {},
    warnings: lostContentWarnings(entries, fileName),
  };
  for (const sheet of workbook.worksheets) {
    const { map, warnings } = detectColumns(sheet, cfg);
    const headerRow = cfg?.header_row ?? 1;
    const columns = [map.keyword, map.url].flatMap((letters) => (letters ? [mappedColumn(letters)] : []));
    info.sheets.push(sheet.name);
    info.detected[sheet.name] = map;
    info.rowCount[sheet.name] = dataRows(sheet, headerRow, columns).length;
    info.warnings.push(...warnings, ...mergeWarnings(sheet, map, headerRow));
  }
  info.warnings.push(...missingWarnings(info, cfg?.header_row ?? 1, cfg));
  return info;
}

/**
 * Every row with a keyword or a URL, as read. A row to skip is recognisable from its data: an empty
 * `key.keyword`, a null `key.domain`, or (when configured) a non-null `existingRanking`. The engine
 * turns that into SKIPPED, with the setting in force then, so the setting is not applied here.
 */
export async function readRows(bytes: Uint8Array, sheetName: string, map: ColumnMap): Promise<InputRow[]> {
  const sheet = sheetNamed(await loadWorkbook(bytes), sheetName);
  const keywordColumn = mappedColumn(map.keyword);
  const urlColumn = mappedColumn(map.url);
  const rankingColumn = map.ranking === null ? null : mappedColumn(map.ranking);

  return dataRows(sheet, map.headerRow, [keywordColumn, urlColumn]).map((row) => {
    const keyword = cellText(row.getCell(keywordColumn).value).trim();
    const url = cellText(row.getCell(urlColumn).value);
    return {
      key: { sheet: sheetName, row: row.number, keyword, domain: domainOf(url) },
      url,
      existingRanking: rankingColumn === null ? null : rankingValue(row.getCell(rankingColumn).value),
    };
  });
}

function rankingValue(value: ExcelJS.CellValue): string | number | null {
  const result = value && typeof value === 'object' && 'result' in value ? value.result : value;
  if (typeof result === 'number') return result;
  const text = cellText(value).trim();
  return text === '' ? null : text;
}
