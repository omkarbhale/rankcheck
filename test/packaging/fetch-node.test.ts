// packaging/fetch-node.mjs against a copy of the nodejs.org layout served on loopback.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { crc32 } from 'node:zlib';

const run = promisify(execFile);
const script = fileURLToPath(new URL('../../packaging/fetch-node.mjs', import.meta.url));
const FOLDER = 'node-v24.9.0-win-x64';

/** A ZIP of uncompressed entries, written here so the test does not trust the packaging code's own writer. */
function storedZip(files: Record<string, string>): Buffer {
  const bodies: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    local.copy(entry, 16, 14, 26);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(offset, 42);
    bodies.push(local, Buffer.from(name), data);
    directory.push(entry, Buffer.from(name));
    offset += 30 + name.length + data.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...bodies, ...directory, end]);
}

const zip = storedZip({ [`${FOLDER}/README.md`]: 'readme', [`${FOLDER}/node.exe`]: 'the node binary' });
const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');

/** Serves the two checksum lists and the zip, and counts the zip downloads. */
async function dist(t: test.TestContext, hash: string, listed = `${FOLDER}.zip`) {
  const sums = `${'0'.repeat(64)}  node-v24.9.0-linux-x64.tar.xz\n${hash}  ${listed}\n`;
  const served = { zips: 0 };
  const server = createServer((request, response) => {
    if (request.url === '/latest-v24.x/SHASUMS256.txt' || request.url === '/v24.9.0/SHASUMS256.txt') {
      response.end(sums);
    } else if (request.url === `/v24.9.0/${FOLDER}.zip`) {
      served.zips++;
      response.end(zip);
    } else {
      response.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const out = await mkdtemp(path.join(os.tmpdir(), 'rankcheck node '));
  t.after(() => rm(out, { recursive: true, force: true }));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { out, served, fetchNode: () => run(process.execPath, [script, '--out', out, '--base-url', url]) };
}

test('node.exe comes out of the verified zip, and a good download is reused', async (t) => {
  const { out, served, fetchNode } = await dist(t, sha256(zip));
  const first = await fetchNode();
  assert.match(first.stdout, /Node\.js v24\.9\.0: .*node\.exe/);
  assert.equal(await readFile(path.join(out, 'node.exe'), 'utf8'), 'the node binary');

  await fetchNode();
  assert.equal(served.zips, 1);
});

test('a zip that does not match SHASUMS256.txt is refused and nothing is kept', async (t) => {
  const { out, fetchNode } = await dist(t, 'f'.repeat(64));
  await assert.rejects(fetchNode(), /SHA-256 is [0-9a-f]{64}, SHASUMS256\.txt says f{64}/);
  assert.equal(existsSync(path.join(out, 'node.exe')), false);
  assert.equal(existsSync(path.join(out, `${FOLDER}.zip`)), false);
});

test('a checksum list without a Node 24 win-x64 zip is refused', async (t) => {
  const { fetchNode } = await dist(t, sha256(zip), 'node-v25.0.0-win-x64.zip');
  await assert.rejects(fetchNode(), /no Node\.js 24 win-x64 zip/);
});
