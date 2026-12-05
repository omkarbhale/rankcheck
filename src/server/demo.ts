// The window against a fake engine, for working on the UI by hand. Nothing leaves the machine and no search runs.
//   node src/server/demo.ts [rows]
// then open the printed address in any browser.
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openConfigStore } from '../config/index.ts';
import { createHandoffBridge } from '../handoff/bridge.ts';
import { computeMetrics } from '../metrics/index.ts';
import { workbookIO } from '../workbook/index.ts';
import { startServer } from './server.ts';
import { FAKE_PREFLIGHT, FakeEngine, sampleWorkbook } from './testing.ts';

const dir = await mkdtemp(path.join(tmpdir(), 'rankcheck-demo-'));
const config = await openConfigStore({ path: path.join(dir, 'config.toml') });
config.update({ output: { dir: path.join(dir, 'runs') } }, 'file');
const workbook = path.join(dir, 'keywords-demo.xlsx');
await writeFile(workbook, await sampleWorkbook(Number(process.argv[2] ?? 40)));

const bridge = createHandoffBridge({ onError: (error) => console.error(error) });
const server = await startServer({
  config,
  workbook: workbookIO,
  createEngine: (context) => new FakeEngine(context, { bridge, stepMs: 1500, attentionAt: 4 }),
  computeMetrics,
  preflight: async () => FAKE_PREFLIGHT,
  historyDir: dir,
  appVersion: 'demo',
  onQuit: async () => {
    await server.close();
  },
});

console.log(`Open ${server.url}`);
console.log(`and load ${workbook}`);
console.log('Ctrl+C stops.');
