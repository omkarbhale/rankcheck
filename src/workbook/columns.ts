// Finding the keyword, URL and ranking columns in the header row.
import type ExcelJS from 'exceljs';
import type { ColumnMap, Config } from '../contracts/index.ts';
import { cellText, columnLetter, columnNumber } from './cells.ts';

export type Field = 'keyword' | 'url' | 'ranking';

// The header names listed in docs/config.md under [input], in order of preference.
export const SYNONYMS: Record<Field, readonly string[]> = {
  keyword: ['keyword', 'query', 'search term'],
  url: ['url', 'link', 'page', 'website'],
  ranking: ['rank', 'ranking', 'position'],
};
export const FIELDS: readonly Field[] = ['keyword', 'url', 'ranking'];

const normalise = (text: string): string => text.trim().replace(/\s+/g, ' ').toLowerCase();
const mentions = (header: string, field: Field): boolean =>
  SYNONYMS[field].some((word) => new RegExp(`\\b${word}s?\\b`).test(header));

export interface Detection {
  map: Partial<ColumnMap>;
  warnings: string[];
}

/**
 * Maps the columns of one sheet. A configured column (header text, else a letter) wins over
 * auto-detection. Auto-detection takes a header equal to a synonym first, then one that
 * contains a synonym of that field only ("Target URL"). Matching ignores case.
 */
export function detectColumns(sheet: ExcelJS.Worksheet, cfg?: Config['input']): Detection {
  const headerRow = cfg?.header_row ?? 1;
  const headers: { column: number; text: string }[] = [];
  sheet.findRow(headerRow)?.eachCell((cell, column) => {
    const text = normalise(cellText(cell.value));
    if (text !== '') headers.push({ column, text });
  });

  const found = new Map<Field, number>();
  const taken = new Set<number>();
  const warnings: string[] = [];
  const take = (field: Field, column: number): void => {
    found.set(field, column);
    taken.add(column);
  };

  const configured = new Set<Field>();
  for (const field of FIELDS) {
    const wanted = cfg?.[`${field}_column`].trim() ?? '';
    if (wanted === '') continue;
    configured.add(field);
    const column = headers.find((h) => h.text === normalise(wanted))?.column ?? columnNumber(wanted);
    if (column !== null) take(field, column);
    else warnings.push(`Sheet "${sheet.name}": no column "${wanted}" (input.${field}_column) in row ${headerRow}`);
  }

  const auto = FIELDS.filter((field) => !configured.has(field));
  for (const field of auto) {
    for (const word of SYNONYMS[field]) {
      const header = headers.find((h) => !taken.has(h.column) && (h.text === word || h.text === `${word}s`));
      if (!header) continue;
      take(field, header.column);
      break;
    }
  }
  for (const field of auto) {
    if (found.has(field)) continue;
    const header = headers.find(
      (h) => !taken.has(h.column) && FIELDS.every((other) => mentions(h.text, other) === (other === field)),
    );
    if (header) take(field, header.column);
  }

  const map: Partial<ColumnMap> = { headerRow };
  const keyword = found.get('keyword');
  const url = found.get('url');
  const ranking = found.get('ranking');
  if (keyword !== undefined) map.keyword = columnLetter(keyword);
  if (url !== undefined) map.url = columnLetter(url);
  map.ranking = ranking === undefined ? null : columnLetter(ranking);
  return { map, warnings };
}
