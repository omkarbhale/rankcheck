import type { Config } from './config.ts';
import type { InputRow, RowResult } from './rows.ts';

export interface ColumnMap {
  keyword: string; // column letters
  url: string;
  ranking: string | null;
  headerRow: number;
}

export interface WorkbookInfo {
  sheets: string[];
  detected: Record<string, Partial<ColumnMap>>; // per sheet
  rowCount: Record<string, number>;
  warnings: string[]; // charts, pivots, macros, merged cells in mapped columns…
}

export interface WorkbookIO {
  // cfg: header_row and the configured columns override auto-detection; without it, row 1 and auto-detection
  inspect(bytes: Uint8Array, fileName: string, cfg?: Config['input']): Promise<WorkbookInfo>;
  readRows(bytes: Uint8Array, sheet: string, map: ColumnMap, cfg: Config['input']): Promise<InputRow[]>;
  writeFilled(
    inputBytes: Uint8Array,
    sheet: string,
    map: ColumnMap,
    results: Iterable<RowResult>,
    cfg: Config['output'],
    outPath: string,
  ): Promise<void>;
  // writes to outPath + '.tmp' then renames; throws WorkbookLockedError when Windows reports EBUSY/EPERM
}
