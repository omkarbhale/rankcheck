// Inspecting a workbook and reading its rows.
import type ExcelJS from 'exceljs';
import type { ColumnMap, Config, InputRow, SkipReason, WorkbookInfo } from '../contracts/index.ts';
import { cellText, columnNumber } from './cells.ts';
import { detectColumns } from './columns.ts';
import { domainOf } from './domain.ts';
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

export async function inspect(bytes: Uint8Array, fileName: string, cfg?: Config['input']): Promise<WorkbookInfo> {
  const entries = zipEntryNames(bytes);
  if (!entries?.includes('xl/workbook.xml')) {
    throw new Error(`${fileName} is not an .xlsx workbook (or it is password-protected)`);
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
  return info;
}

export async function readRows(
  bytes: Uint8Array,
  sheetName: string,
  map: ColumnMap,
  cfg: Config['input'],
): Promise<InputRow[]> {
  const sheet = sheetNamed(await loadWorkbook(bytes), sheetName);
  const keywordColumn = mappedColumn(map.keyword);
  const urlColumn = mappedColumn(map.url);
  const rankingColumn = map.ranking === null ? null : mappedColumn(map.ranking);

  return dataRows(sheet, map.headerRow, [keywordColumn, urlColumn]).map((row) => {
    const keyword = cellText(row.getCell(keywordColumn).value).trim();
    const url = cellText(row.getCell(urlColumn).value);
    const domain = domainOf(url);
    const existingRanking = rankingColumn === null ? null : rankingValue(row.getCell(rankingColumn).value);
    const input: InputRow = {
      key: { sheet: sheetName, row: row.number, keyword, domain },
      url,
      existingRanking,
    };
    const skip: SkipReason | null =
      keyword === ''
        ? 'empty-keyword'
        : domain === null
          ? 'invalid-url'
          : cfg.skip_rows_with_ranking && existingRanking !== null
            ? 'has-ranking'
            : null;
    if (skip) input.skip = skip;
    return input;
  });
}

function rankingValue(value: ExcelJS.CellValue): string | number | null {
  const result = value && typeof value === 'object' && 'result' in value ? value.result : value;
  if (typeof result === 'number') return result;
  const text = cellText(value).trim();
  return text === '' ? null : text;
}
