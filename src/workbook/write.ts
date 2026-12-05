// Filling a loaded workbook with results. Only the ranking cells and the added columns change.
import type ExcelJS from 'exceljs';
import type { AddedColumn, ColumnMap, Config, RowResult } from '../contracts/index.ts';
import { setCellValue } from './exceljs-fixes.ts';
import { mappedColumn } from './read.ts';

const MAX_CELL_TEXT = 32767;
const NEW_RANKING_HEADER = 'Ranking';

const ADDED: Record<AddedColumn, { header: string; width: number; value: (r: RowResult) => string | number | null }> = {
  status: { header: 'Status', width: 18, value: (r) => r.status },
  page: { header: 'Page', width: 10, value: (r) => (r.status === 'FOUND' ? (r.match?.page ?? null) : null) },
  position: {
    header: 'Position on page',
    width: 19,
    value: (r) => (r.status === 'FOUND' ? (r.match?.positionOnPage ?? null) : null),
  },
  result_url: { header: 'Result URL', width: 50, value: (r) => r.match?.shownUrl ?? null },
  result_title: { header: 'Result title', width: 40, value: (r) => r.match?.title ?? null },
  checked_at: { header: 'Checked at', width: 20, value: (r) => localTime(r.checkedAt) },
  screenshot: { header: 'Screenshot', width: 40, value: (r) => screenshots(r).join(';') },
  rank_source: { header: 'Rank source', width: 14, value: (r) => r.rankSource },
  notes: { header: 'Notes', width: 40, value: notes },
};

/** `yyyy-mm-dd hh:mm:ss` in this computer's time zone. */
function localTime(iso: string | null): string | null {
  const at = new Date(iso ?? Number.NaN);
  if (Number.isNaN(at.getTime())) return null;
  const two = (n: number): string => String(n).padStart(2, '0');
  const date = `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
  return `${date} ${two(at.getHours())}:${two(at.getMinutes())}:${two(at.getSeconds())}`;
}

/**
 * The decisive screenshots, relative to the run folder: the page of the match when found, both
 * pages when not in the top 20, else the last one taken.
 */
function screenshots(r: RowResult): string[] {
  const pages = r.status === 'FOUND' && r.match ? r.pages.filter((p) => p.page === r.match?.page) : [...r.pages];
  const paths = pages.flatMap((p) => (p.screenshot ? [p.screenshot.replaceAll('\\', '/')] : []));
  return r.status === 'NOT_IN_TOP_20' ? paths : paths.slice(-1);
}

function notes(r: RowResult): string {
  const all = [r.failure, r.skip, ...r.notes, ...r.pages.flatMap((p) => p.notes)];
  return [...new Set(all.filter((note) => note !== undefined && note !== ''))].join('; ');
}

function rankingValue(r: RowResult, cfg: Config['output']): string | number | null {
  if (r.status === 'FOUND') return r.rank;
  if (r.status === 'NOT_IN_TOP_20') return cfg.not_found_value;
  // A row skipped because its ranking is already filled keeps that ranking.
  if (r.skip === 'has-ranking') return null;
  return cfg.failed_value === '' ? null : cfg.failed_value;
}

/** The right-most column holding a value or a merge, from the header row down. */
function lastUsedColumn(sheet: ExcelJS.Worksheet, headerRow: number): number {
  let last = 0;
  sheet.eachRow((row, number) => {
    if (number < headerRow) return;
    row.eachCell((cell, column) => {
      if (column > last && (cell.isMerged || (cell.value !== null && cell.value !== ''))) last = column;
    });
  });
  return last;
}

export function fillSheet(
  sheet: ExcelJS.Worksheet,
  map: ColumnMap,
  results: Iterable<RowResult>,
  cfg: Config['output'],
): void {
  const { headerRow } = map;
  const keywordColumn = mappedColumn(map.keyword);
  let rankingColumn = map.ranking === null ? null : mappedColumn(map.ranking);
  let last = Math.max(lastUsedColumn(sheet, headerRow), keywordColumn, mappedColumn(map.url), rankingColumn ?? 0);

  const styleSource = sheet.getCell(headerRow, rankingColumn ?? keywordColumn);
  const headerStyle = structuredClone(styleSource.style);
  const addColumn = (title: string, width: number): number => {
    const column = ++last;
    const cell = sheet.getCell(headerRow, column);
    cell.value = title;
    cell.style = structuredClone(headerStyle);
    // A width already set on the empty column is the sheet's own.
    sheet.getColumn(column).width ??= width;
    return column;
  };
  rankingColumn ??= addColumn(NEW_RANKING_HEADER, 10);
  const added = cfg.added_columns.map((name) => ({
    name,
    column: addColumn(cfg.column_prefix + ADDED[name].header, ADDED[name].width),
  }));

  for (const result of results) {
    const { row, sheet: resultSheet } = result.key;
    if (resultSheet !== sheet.name || row <= headerRow) continue;

    const ranking = rankingValue(result, cfg);
    const rankingCell = sheet.getCell(row, rankingColumn);
    // Writing to the lower part of a merge would overwrite the row that owns it.
    if (ranking !== null && rankingCell.master === rankingCell) setCellValue(rankingCell, ranking);

    for (const { name, column } of added) {
      const value = ADDED[name].value(result);
      if (value === null || value === '') continue;
      const cell = sheet.getCell(row, column);
      cell.value = typeof value === 'string' ? value.slice(0, MAX_CELL_TEXT) : value;
      // Two screenshots share one cell, which can hold only one link, so they stay plain text.
      if (name === 'screenshot' && screenshots(result).length === 1) {
        cell.value = { text: String(value), hyperlink: String(value) };
        cell.style = { ...cell.style, font: { ...cell.style.font, color: { argb: 'FF0563C1' }, underline: true } };
      }
    }
  }
}
