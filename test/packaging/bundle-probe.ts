// Built by build.test.ts in place of src/main.ts and then run with no node_modules around: it uses every dependency
// through the application's modules, so a dependency that does not survive bundling fails here and not on the
// friend's PC. It prints one JSON line.
import ExcelJS from 'exceljs';
import { WebSocketServer } from 'ws';
import { createBrowserSession } from '../../src/browser/index.ts';
import { defaultConfig, parseConfig, renderConfig } from '../../src/config/index.ts';
import { SERP_ANALYSE_SOURCE } from '../../src/serp/analyse.page.ts';
import { SERP_DECORATE_SOURCE } from '../../src/serp/decorate.page.ts';
import { workbookIO } from '../../src/workbook/index.ts';

const book = new ExcelJS.Workbook();
const sheet = book.addWorksheet('Sheet1');
sheet.addRow(['Keyword', 'URL', 'Ranking']);
sheet.addRow(['running shoes', 'https://www.example.com/', '']);
const bytes = new Uint8Array(await book.xlsx.writeBuffer());
const info = await workbookIO.inspect(bytes, 'probe.xlsx');

const config = parseConfig(renderConfig(defaultConfig())).config;
const session = createBrowserSession({ analyseSource: SERP_ANALYSE_SOURCE, decorateSource: SERP_DECORATE_SOURCE });
new WebSocketServer({ noServer: true }).close();

console.log(
  JSON.stringify({
    rowCount: info.rowCount,
    googleDomain: config.google.domain,
    launch: typeof session.launch,
    // The page scripts must stand alone as text.
    pageScripts: [SERP_ANALYSE_SOURCE, SERP_DECORATE_SOURCE].map((source) => typeof new Function(`return ${source}`)()),
    helpers: /__name\(|__require\(|import_/.test(SERP_ANALYSE_SOURCE + SERP_DECORATE_SOURCE),
  }),
);
