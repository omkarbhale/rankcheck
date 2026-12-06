// The sample workbook the Run screen offers, and the description of what a workbook must contain. Both come from the
// detection rules in columns.ts and from the settings, so what the screen says cannot drift from what is accepted.
import ExcelJS from 'exceljs';
import type { Config, WorkbookGuide } from '../contracts/index.ts';
import { columnNumber } from './cells.ts';
import { FIELDS, type Field, SYNONYMS } from './columns.ts';
import { NEW_RANKING_HEADER } from './write.ts';

export const TEMPLATE_FILE_NAME = 'rankcheck-template.xlsx';

/** The two cells of the example row. Neither holds a web address, so rankcheck skips the row instead of searching. */
const EXAMPLE_ROW = ['Example: type your first keyword here', 'Example: type your website here, like www.yoursite.com'];

const DEFAULT_HEADER: Record<Field, string> = {
  keyword: SYNONYMS.keyword[0]!.replace(/^./, (c) => c.toUpperCase()),
  url: SYNONYMS.url[0]!.toUpperCase(),
  ranking: NEW_RANKING_HEADER,
};

export function workbookGuide(cfg: Config['input']): WorkbookGuide {
  return {
    headerRow: cfg.header_row,
    columns: FIELDS.map((field) => ({
      field,
      names: [...SYNONYMS[field]],
      configured: cfg[`${field}_column`].trim(),
    })),
    sheet: cfg.sheet,
    skipRowsWithRanking: cfg.skip_rows_with_ranking,
    newRankingHeader: NEW_RANKING_HEADER,
    templateName: TEMPLATE_FILE_NAME,
  };
}

/** Where each field goes and what its header says, honouring configured columns so the template loads as is. */
function layout(cfg: Config['input']): { field: Field; column: number; header: string }[] {
  const used = new Set<number>();
  const placed = new Map<Field, { column: number | null; header: string }>();
  for (const field of FIELDS) {
    const wanted = cfg[`${field}_column`].trim();
    const letters = wanted === '' ? null : columnNumber(wanted);
    const header = wanted !== '' && letters === null ? wanted : DEFAULT_HEADER[field];
    if (letters !== null) used.add(letters);
    placed.set(field, { column: letters, header });
  }
  let next = 1;
  return FIELDS.map((field) => {
    const { column, header } = placed.get(field)!;
    if (column !== null) return { field, column, header };
    while (used.has(next)) next++;
    used.add(next);
    return { field, column: next, header };
  });
}

/** An .xlsx with the header row, one example row to type over, and nothing else. */
export async function buildTemplate(cfg: Config['input']): Promise<Uint8Array> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Keywords');
  const placed = layout(cfg);
  const widths: Record<Field, number> = { keyword: 36, url: 48, ranking: 12 };
  for (const { field, column, header } of placed) {
    sheet.getColumn(column).width = widths[field];
    const cell = sheet.getCell(cfg.header_row, column);
    cell.value = header;
    cell.font = { bold: true };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE7EEF8' } };
  }
  const example = [placed.find((p) => p.field === 'keyword')!, placed.find((p) => p.field === 'url')!];
  example.forEach(({ column }, i) => {
    const cell = sheet.getCell(cfg.header_row + 1, column);
    cell.value = EXAMPLE_ROW[i]!;
    cell.font = { italic: true, color: { argb: 'FF7F7F7F' } };
  });
  sheet.views = [{ state: 'frozen', ySplit: cfg.header_row }];
  return new Uint8Array(await workbook.xlsx.writeBuffer());
}
