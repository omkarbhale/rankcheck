// Narrow workarounds for exceljs 4.4 defects that would damage or block the filled copy.
// Each has a test in workbook.test.ts that fails without it.
import ExcelJS from 'exceljs';
import DataValidationsXform from 'exceljs/lib/xlsx/xform/sheet/data-validations-xform.js';
import { cellText } from './cells.ts';

interface ValidationXform {
  _address: string;
  model: Record<string, unknown>;
  parseClose(name: string): boolean;
}

// exceljs stores a data validation once per cell. A validation on a whole column then takes
// tens of seconds to save and comes back as overlapping ranges. Keep each range as one entry,
// which its writer already emits unchanged.
const proto = (DataValidationsXform as unknown as { prototype: ValidationXform }).prototype;
const parseClose = proto.parseClose;
proto.parseClose = function (this: ValidationXform, name: string): boolean {
  if (name !== 'dataValidation') return parseClose.call(this, name);
  const ranges = this._address.split(/\s+/).filter(Boolean);
  this._address = '';
  const result = parseClose.call(this, name);
  const validation = this.model[''];
  delete this.model[''];
  for (const range of ranges) this.model[range] = validation;
  return result;
};

interface TableModel {
  tableRef: string;
  headerRow: boolean;
  totalsRow: boolean;
  autoFilterRef?: string;
  columns: { name: string; filterButton?: boolean }[];
}

// exceljs reads the omitted attributes of an Excel table as false, and so saves the table
// without its header row and filter buttons. Restore both before writing.
function repairTables(sheet: ExcelJS.Worksheet): void {
  for (const table of sheet.getTables() as unknown as { table: TableModel }[]) {
    const model = table.table;
    const [first = '', last = ''] = model.tableRef.split(':');
    const top = sheet.getCell(first);
    // Excel keeps a table's header cells equal to its column names.
    model.headerRow ||= model.columns.some(
      (column, i) => cellText(sheet.getCell(Number(top.row), Number(top.col) + i).value) === column.name,
    );
    if (model.autoFilterRef) {
      for (const column of model.columns) column.filterButton ??= true;
    } else {
      const bottom = sheet.getCell(last);
      const end = model.totalsRow ? sheet.getCell(Number(bottom.row) - 1, Number(bottom.col)).address : last;
      model.autoFilterRef = `${first}:${end}`;
      for (const column of model.columns) column.filterButton = false;
    }
  }
}

export async function loadWorkbook(bytes: Uint8Array): Promise<ExcelJS.Workbook> {
  const workbook = new ExcelJS.Workbook();
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  await workbook.xlsx.load(buffer as unknown as ExcelJS.Buffer);
  for (const sheet of workbook.worksheets) repairTables(sheet);
  return workbook;
}

/**
 * Sets a cell's value. Overwriting the first cell of a shared (filled-down) formula would make
 * exceljs refuse to save, so the cells sharing it get formulas of their own first.
 */
export function setCellValue(cell: ExcelJS.Cell, value: ExcelJS.CellValue): void {
  if (cell.formulaType === ExcelJS.FormulaType.Master) {
    cell.worksheet.eachRow((row) => {
      row.eachCell((other) => {
        const shared = other.value as { sharedFormula?: string; result?: unknown } | null;
        if (shared?.sharedFormula !== cell.address) return;
        other.value = { formula: other.formula, result: shared.result } as ExcelJS.CellFormulaValue;
      });
    });
  }
  cell.value = value;
}
