// Downloads the official Node.js 24 LTS win-x64 zip, checks it against SHASUMS256.txt and takes node.exe out of it.
//
//   node packaging/fetch-node.mjs [--out <folder>] [--base-url <url of a copy of https://nodejs.org/dist>]
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readZipEntry } from './zip.mjs';

const NODE_DIST = 'https://nodejs.org/dist';
const LINE = 'latest-v24.x';

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

async function download(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

/** The win-x64 zip that a SHASUMS256.txt lists. */
function winZip(sums) {
  const match = /^([0-9a-f]{64}) {2}(node-(v24\.\d+\.\d+)-win-x64)\.zip$/m.exec(sums);
  if (!match) throw new Error('SHASUMS256.txt lists no Node.js 24 win-x64 zip');
  const [, hash, folder, version] = match;
  return { hash, folder, version, file: `${folder}.zip` };
}

/**
 * Leaves the newest Node.js 24 node.exe in `outDir`. A zip downloaded earlier is reused while its hash still matches.
 *
 * @returns {Promise<{ nodeExe: string, version: string }>}
 */
export async function fetchNode({ outDir, baseUrl = NODE_DIST }) {
  const { version } = winZip((await download(`${baseUrl}/${LINE}/SHASUMS256.txt`)).toString('utf8'));
  // From here on use the version's own folder, so a release published meanwhile cannot mix two versions.
  const folderUrl = `${baseUrl}/${version}`;
  const release = winZip((await download(`${folderUrl}/SHASUMS256.txt`)).toString('utf8'));

  await mkdir(outDir, { recursive: true });
  const zipPath = path.join(outDir, release.file);
  let zip = await readFile(zipPath).catch(() => null);
  if (!zip || sha256(zip) !== release.hash) {
    console.log(`downloading ${folderUrl}/${release.file}`);
    zip = await download(`${folderUrl}/${release.file}`);
    const actual = sha256(zip);
    if (actual !== release.hash) {
      throw new Error(`${release.file}: SHA-256 is ${actual}, SHASUMS256.txt says ${release.hash}`);
    }
    await writeFile(`${zipPath}.tmp`, zip);
    await rename(`${zipPath}.tmp`, zipPath);
  }

  const nodeExe = path.join(outDir, 'node.exe');
  await writeFile(nodeExe, readZipEntry(zip, `${release.folder}/node.exe`));
  return { nodeExe, version: release.version };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { out: { type: 'string' }, 'base-url': { type: 'string' } } });
  const outDir = path.resolve(values.out ?? fileURLToPath(new URL('../dist/node', import.meta.url)));
  const { nodeExe, version } = await fetchNode({ outDir, baseUrl: values['base-url'] });
  console.log(`Node.js ${version}: ${nodeExe}`);
}
