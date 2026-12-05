// Builds the zip the friend downloads: dist/rankcheck-<version>-win-x64.zip, laid out as in docs/design.md.
//
//   npm run build [-- --node <node.exe>] [--out <folder>] [--entry <file>]
//
// Without --node, node.exe is downloaded and verified by fetch-node.mjs.
import * as esbuild from 'esbuild';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { fetchNode } from './fetch-node.mjs';
import { writeZip } from './zip.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const MAX_ZIP_BYTES = 45_000_000;
const TOP = 'rankcheck';

const { values } = parseArgs({
  options: { node: { type: 'string' }, out: { type: 'string' }, entry: { type: 'string' } },
});
const outDir = path.resolve(values.out ?? path.join(root, 'dist'));

/** The application and its dependencies in one ES module, in memory. */
async function bundle(entry) {
  const result = await esbuild.build({
    absWorkingDir: root,
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    // Never minify or keep names: SERP_ANALYSE_SOURCE and SERP_DECORATE_SOURCE are functions turned into text and
    // run inside the page, where a helper added to the bundle would not exist.
    minify: false,
    keepNames: false,
    // Some dependencies are CommonJS and call require() for Node's own modules.
    banner: {
      js: [
        "import { createRequire as __rankcheckCreateRequire } from 'node:module';",
        'const require = __rankcheckCreateRequire(import.meta.url);',
      ].join('\n'),
    },
    legalComments: 'eof',
    outfile: 'rankcheck.mjs',
    write: false,
  });
  return result.outputFiles[0].contents;
}

/** The UI's static files, which are served as they are. Tests and developer notes stay behind. */
async function uiFiles() {
  const ui = path.join(root, 'ui');
  const found = await readdir(ui, { recursive: true, withFileTypes: true }).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const files = found
    .filter((item) => item.isFile() && !/\.test\.|\.md$/.test(item.name))
    .map((item) => path.relative(ui, path.join(item.parentPath, item.name)))
    .sort();
  if (files.length === 0) console.warn('warning: ui/ has no files, so the zip has no app\\ui');
  return Promise.all(
    files.map(async (file) => ({
      name: `${TOP}/app/ui/${file.split(path.sep).join('/')}`,
      data: await readFile(path.join(ui, file)),
    })),
  );
}

/** A text file for Windows: CRLF whatever the checkout has. */
async function windowsText(file) {
  const text = await readFile(path.join(root, 'packaging', file), 'utf8');
  return Buffer.from(text.replace(/\r?\n/g, '\r\n'), 'utf8');
}

const { version } = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
const app = await bundle(path.resolve(values.entry ?? path.join(root, 'src', 'main.ts')));
const nodeExe = values.node ?? (await fetchNode({ outDir: path.join(outDir, 'node') })).nodeExe;

const zip = writeZip([
  { name: `${TOP}/Start rankcheck.cmd`, data: await windowsText('Start rankcheck.cmd') },
  { name: `${TOP}/README.txt`, data: await windowsText('README.txt') },
  { name: `${TOP}/runtime/node.exe`, data: await readFile(nodeExe) },
  { name: `${TOP}/app/rankcheck.mjs`, data: app },
  ...(await uiFiles()),
]);
if (zip.length > MAX_ZIP_BYTES) {
  throw new Error(`the zip would be ${zip.length} bytes, over the limit of ${MAX_ZIP_BYTES}`);
}

await mkdir(outDir, { recursive: true });
const zipPath = path.join(outDir, `rankcheck-${version}-win-x64.zip`);
await writeFile(zipPath, zip);
console.log(`${zipPath} (${(zip.length / 1e6).toFixed(1)} MB)`);
