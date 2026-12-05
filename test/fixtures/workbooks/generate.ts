// Regenerates the workbook fixtures: `node test/fixtures/workbooks/generate.ts`.
// The XML is written by hand, the way Excel writes it, so that the tests do not merely read back
// what exceljs itself produced. All names and addresses are made up.
import { writeFileSync } from 'node:fs';
import { crc32 } from 'node:zlib';

const here = new URL('.', import.meta.url);

/** A zip with stored (uncompressed) entries and a fixed timestamp, so output is reproducible. */
function zip(entries: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(entries)) {
    const nameBytes = Buffer.from(name);
    const data = Buffer.from(text);
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0); // version needed
    common.writeUInt32LE(0x58210000, 6); // 2024-01-01 00:00
    common.writeUInt32LE(crc32(data), 10);
    common.writeUInt32LE(data.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(nameBytes.length, 22);
    const local = Buffer.concat([Buffer.from('PK\x03\x04'), common, nameBytes, data]);
    const entry = Buffer.alloc(46);
    entry.write('PK\x01\x02');
    entry.writeUInt16LE(20, 4);
    common.copy(entry, 6);
    entry.writeUInt32LE(offset, 42);
    locals.push(local);
    directory.push(entry, nameBytes);
    offset += local.length;
  }
  const central = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06');
  end.writeUInt16LE(Object.keys(entries).length, 8);
  end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, central, end]);
}

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const RELS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE = 'http://schemas.openxmlformats.org/package/2006';
const TYPE = 'application/vnd.openxmlformats-officedocument';

const relationships = (list: [type: string, target: string, external?: boolean][]): string =>
  `${XML}<Relationships xmlns="${PACKAGE}/relationships">${list
    .map(([type, target, external], i) => {
      const mode = external ? ' TargetMode="External"' : '';
      return `<Relationship Id="rId${i + 1}" Type="${RELS}/${type}" Target="${target}"${mode}/>`;
    })
    .join('')}</Relationships>`;

// Cell styles: 0 plain, 1 header (bold white on blue, border, centred), 2 wrapped text, 3 two decimals.
const STYLES = `${XML}<styleSheet xmlns="${MAIN}">
<fonts count="2"><font><sz val="11"/><name val="Calibri"/><family val="2"/></font><font><b/><sz val="12"/><color rgb="FFFFFFFF"/><name val="Arial"/><family val="2"/></font></fonts>
<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF1F4E78"/><bgColor indexed="64"/></patternFill></fill></fills>
<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border><border><left/><right/><top/><bottom style="medium"><color rgb="FF000000"/></bottom><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="4"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment wrapText="1"/></xf><xf numFmtId="2" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
<dxfs count="1"><dxf><font><color rgb="FF9C0006"/></font></dxf></dxfs>
</styleSheet>`;

type Value = string | number | { f: string; v: string | number } | { shared: number; ref?: string; f?: string; v: number };
type Cell = Value | [value: Value | null, style: number] | null;

interface Sheet {
  name: string;
  rows: Cell[][];
  before?: string; // XML before <sheetData>: views, column widths
  after?: string; // XML after <sheetData>: filter, merges, validations, ...
  rowAttributes?: Record<number, string>;
  links?: [type: string, target: string, external?: boolean][];
}

const escape = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');

function workbook(sheets: Sheet[], extra: Record<string, string> = {}): Buffer {
  const strings: string[] = [];
  const cellXml = (cell: Cell, address: string): string => {
    const [value, style] = Array.isArray(cell) ? cell : [cell, 0];
    const s = style ? ` s="${style}"` : '';
    if (value === null) return style ? `<c r="${address}"${s}/>` : '';
    if (typeof value === 'number') return `<c r="${address}"${s}><v>${value}</v></c>`;
    if (typeof value === 'string') {
      if (!strings.includes(value)) strings.push(value);
      return `<c r="${address}"${s} t="s"><v>${strings.indexOf(value)}</v></c>`;
    }
    if ('shared' in value) {
      const formula = value.ref
        ? `<f t="shared" ref="${value.ref}" si="${value.shared}">${escape(value.f ?? '')}</f>`
        : `<f t="shared" si="${value.shared}"/>`;
      return `<c r="${address}"${s}>${formula}<v>${value.v}</v></c>`;
    }
    const type = typeof value.v === 'string' ? ' t="str"' : '';
    return `<c r="${address}"${s}${type}><f>${escape(value.f)}</f><v>${escape(String(value.v))}</v></c>`;
  };

  const parts: Record<string, string> = {};
  sheets.forEach((sheet, i) => {
    const rows = sheet.rows.map((cells, r) => {
      const inner = cells.map((cell, c) => cellXml(cell, `${String.fromCharCode(65 + c)}${r + 1}`)).join('');
      return `<row r="${r + 1}"${sheet.rowAttributes?.[r + 1] ?? ''}>${inner}</row>`;
    });
    parts[`xl/worksheets/sheet${i + 1}.xml`] =
      `${XML}<worksheet xmlns="${MAIN}" xmlns:r="${RELS}">${sheet.before ?? ''}<sheetData>${rows.join('')}</sheetData>${sheet.after ?? ''}</worksheet>`;
    if (sheet.links) parts[`xl/worksheets/_rels/sheet${i + 1}.xml.rels`] = relationships(sheet.links);
  });

  const override = (part: string, type: string): string => `<Override PartName="/${part}" ContentType="${type}"/>`;
  const overrides = [
    override('xl/workbook.xml', `${TYPE}.spreadsheetml.sheet.main+xml`),
    override('xl/styles.xml', `${TYPE}.spreadsheetml.styles+xml`),
    override('xl/sharedStrings.xml', `${TYPE}.spreadsheetml.sharedStrings+xml`),
    ...sheets.map((_, i) => override(`xl/worksheets/sheet${i + 1}.xml`, `${TYPE}.spreadsheetml.worksheet+xml`)),
    ...Object.keys(extra)
      .filter((part) => part.startsWith('xl/tables/'))
      .map((part) => override(part, `${TYPE}.spreadsheetml.table+xml`)),
  ];

  return zip({
    '[Content_Types].xml': `${XML}<Types xmlns="${PACKAGE}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${overrides.join('')}</Types>`,
    '_rels/.rels': relationships([['officeDocument', 'xl/workbook.xml']]),
    'xl/workbook.xml': `${XML}<workbook xmlns="${MAIN}" xmlns:r="${RELS}"><sheets>${sheets
      .map((sheet, i) => `<sheet name="${sheet.name}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`)
      .join('')}</sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': relationships([
      ...sheets.map((_, i): [string, string] => ['worksheet', `worksheets/sheet${i + 1}.xml`]),
      ['styles', 'styles.xml'],
      ['sharedStrings', 'sharedStrings.xml'],
    ]),
    'xl/styles.xml': STYLES,
    ...parts,
    'xl/sharedStrings.xml': `${XML}<sst xmlns="${MAIN}" count="${strings.length}" uniqueCount="${strings.length}">${strings
      .map((text) => `<si><t xml:space="preserve">${escape(text)}</t></si>`)
      .join('')}</sst>`,
    ...extra,
  });
}

const frozenHeader =
  '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A2" sqref="A2"/></sheetView></sheetViews>';

// A sheet with the formatting a hand-kept keyword list tends to have.
const formatted = workbook([
  {
    name: 'Keywords',
    before: `${frozenHeader}<sheetFormatPr defaultRowHeight="15"/><cols><col min="1" max="1" width="32.7109375" customWidth="1"/><col min="2" max="2" width="45.7109375" customWidth="1"/><col min="3" max="3" width="12.7109375" customWidth="1"/><col min="4" max="4" width="18.7109375" customWidth="1"/><col min="5" max="5" width="9.7109375" customWidth="1"/></cols>`,
    rowAttributes: { 1: ' ht="24" customHeight="1"' },
    rows: [
      [['Keyword', 1], ['URL', 1], ['Ranking', 1], ['Owner', 1], ['Score', 1]],
      [['trail running shoes', 2], 'https://www.Example.com/shoes/trail', null, 'Asha', [1.5, 3]],
      [['  road running shoes  ', 2], 'https://www.example.com/shoes/road', 7, 'Ben', [2, 3]],
      [['running socks', 2], 'example.com/socks', [null, 3], 'Asha', [{ f: 'E2+E3', v: 3.5 }, 3]],
      [null, 'https://example.com/hats', null, 'Ben'],
      [['no address', 2], 'not a url', '  ', 'Ben'],
      [['running shorts', 2], 'https://shop.example.com/shorts', '>20', 'Asha'],
      [],
      [null, null, null, 'checked by hand in November'],
    ],
    after: `<autoFilter ref="A1:E7"/><mergeCells count="1"><mergeCell ref="D9:E9"/></mergeCells><conditionalFormatting sqref="E2:E7"><cfRule type="cellIs" dxfId="0" priority="1" operator="greaterThan"><formula>1.75</formula></cfRule></conditionalFormatting><dataValidations count="2"><dataValidation type="list" allowBlank="1" showInputMessage="1" showErrorMessage="1" sqref="D2:D1048576"><formula1>"Asha,Ben"</formula1></dataValidation><dataValidation type="whole" operator="between" allowBlank="1" showErrorMessage="1" sqref="C2:C801"><formula1>1</formula1><formula2>100</formula2></dataValidation></dataValidations><hyperlinks><hyperlink ref="B2" r:id="rId1"/></hyperlinks><pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>`,
    links: [['hyperlink', 'https://www.example.com/shoes/trail', true]],
  },
  { name: 'Read me', rows: [['Notes for whoever fills this in']] },
]);

const noRanking = workbook([
  {
    name: 'Sheet1',
    before: '<cols><col min="1" max="2" width="30.7109375" customWidth="1"/></cols>',
    rows: [
      [['Search Term', 1], ['Target URL', 1]],
      ['trail running shoes', 'https://example.com/'],
      ['road running shoes', 'https://example.com/'],
    ],
  },
]);

// A keyword list formatted as an Excel table, with a filled-down formula in the ranking column.
const table = workbook(
  [
    {
      name: 'Sheet1',
      rows: [
        ['Keyword', 'URL', 'Ranking'],
        ['one', 'https://example.com/', { shared: 0, ref: 'C2:C4', f: 'ROW()', v: 2 }],
        ['two', 'https://example.com/', { shared: 0, v: 3 }],
        ['three', 'https://example.com/', { shared: 0, v: 4 }],
      ],
      after: '<tableParts count="1"><tablePart r:id="rId1"/></tableParts>',
      links: [['table', '../tables/table1.xml']],
    },
  ],
  {
    'xl/tables/table1.xml': `${XML}<table xmlns="${MAIN}" id="1" name="Table1" displayName="Table1" ref="A1:C4" totalsRowShown="0"><autoFilter ref="A1:C4"/><tableColumns count="3"><tableColumn id="1" name="Keyword"/><tableColumn id="2" name="URL"/><tableColumn id="3" name="Ranking"/></tableColumns><tableStyleInfo name="TableStyleMedium2" showFirstColumn="0" showLastColumn="0" showRowStripes="1" showColumnStripes="0"/></table>`,
  },
);

// Everything that earns a warning. The chart, pivot and macro parts are stand-ins: only their
// names matter, because exceljs never reads them.
const warnings = workbook(
  [
    {
      name: 'Sheet1',
      rows: [
        ['Report'],
        ['Keyword', 'URL', 'Position'],
        ['one', 'https://example.com/', null],
        [null, 'https://example.com/', null],
      ],
      after: '<mergeCells count="2"><mergeCell ref="A1:C1"/><mergeCell ref="A3:A4"/></mergeCells>',
    },
  ],
  {
    'xl/charts/chart1.xml': `${XML}<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"/>`,
    'xl/pivotTables/pivotTable1.xml': `${XML}<pivotTableDefinition xmlns="${MAIN}"/>`,
    'xl/vbaProject.bin': 'stand-in',
  },
);

for (const [name, bytes] of Object.entries({
  'formatted.xlsx': formatted,
  'no-ranking.xlsx': noRanking,
  'table.xlsx': table,
  'warnings.xlsm': warnings,
})) {
  writeFileSync(new URL(name, here), bytes);
}
