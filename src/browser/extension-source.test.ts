import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { crc32, deflateRawSync } from 'node:zlib';
import {
  chromeUserDataDir,
  compareVersions,
  copyExtension,
  copyFromChromeProfiles,
  crxDownloadUrl,
  downloadExtension,
  findInChromeProfiles,
  readExtensionFolder,
  stripCrx3Header,
} from './extension-source.ts';
import { removeTempDir, tempDir } from './testing.ts';
import { readZip } from './zip.ts';

const ID = 'ehgbmeaekkaeajmapeefcolejlaamdip';

/** A minimal ZIP writer: stored when `deflate` is false. */
function zip(files: Record<string, string>, deflate = true): Buffer {
  const locals: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text);
    const body = deflate ? deflateRawSync(data) : data;
    const fields = Buffer.alloc(26); // version, flags, method, time, date, crc, sizes, name and extra lengths
    fields.writeUInt16LE(20, 0);
    fields.writeUInt16LE(deflate ? 8 : 0, 4);
    fields.writeUInt32LE(crc32(data), 10);
    fields.writeUInt32LE(body.length, 14);
    fields.writeUInt32LE(data.length, 18);
    fields.writeUInt16LE(Buffer.byteLength(name), 22);
    const local = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), fields, Buffer.from(name), body]);
    const entry = Buffer.alloc(46);
    entry.write('PK\x01\x02', 'latin1');
    entry.writeUInt16LE(20, 4);
    fields.copy(entry, 6, 0, 26);
    entry.writeUInt32LE(offset, 42);
    directory.push(entry, Buffer.from(name));
    locals.push(local);
    offset += local.length;
  }
  const central = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 'latin1');
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, central, end]);
}

function crx(archive: Buffer): Buffer {
  const header = Buffer.alloc(12 + 5);
  header.write('Cr24', 'latin1');
  header.writeUInt32LE(3, 4);
  header.writeUInt32LE(5, 8);
  return Buffer.concat([header, archive]);
}

const manifest = (version: string) => JSON.stringify({ name: 'Google rank checker', version });

async function writeFiles(root: string, files: Record<string, string>): Promise<void> {
  for (const [name, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), text);
  }
}

const listing = async (dir: string) =>
  (await readdir(dir, { recursive: true })).map((name) => name.replaceAll(path.sep, '/')).sort();

const answer = (body: Buffer, status = 200) =>
  (async () => new Response(new Uint8Array(body), { status })) as typeof fetch;

test('reads stored and deflated entries and refuses unsafe or damaged archives', () => {
  for (const deflate of [true, false]) {
    const entries = readZip(zip({ 'a.txt': 'alpha', 'sub/': '', 'sub/b.txt': 'beta' }, deflate));
    assert.deepEqual(
      entries.map((entry) => [entry.name, entry.data.toString()]),
      [
        ['a.txt', 'alpha'],
        ['sub/b.txt', 'beta'],
      ],
    );
  }
  for (const name of ['../out.txt', '/abs.txt', 'a/../../out', 'C:/x', 'a\\..\\b']) {
    assert.throws(() => readZip(zip({ [name]: 'x' })), /unsafe path/, name);
  }
  assert.throws(() => readZip(Buffer.from('not a zip at all, but long enough to be searched')), /not a ZIP/);
  const damaged = zip({ 'a.txt': 'alpha' }, false);
  damaged[damaged.indexOf('alpha')] = 0x41;
  assert.throws(() => readZip(damaged), /corrupt ZIP entry/);
});

test('strips the CRX3 header', () => {
  const archive = zip({ 'a.txt': 'alpha' });
  assert.deepEqual(stripCrx3Header(crx(archive)), archive);
  assert.throws(() => stripCrx3Header(archive), /not a CRX file/);
  const old = crx(archive);
  old.writeUInt32LE(2, 4);
  assert.throws(() => stripCrx3Header(old), /unsupported CRX version 2/);
});

test('downloads from the Web Store endpoint and unpacks without _metadata', async () => {
  const url = new URL(crxDownloadUrl(ID, '158.0.8127.107'));
  assert.equal(url.origin, 'https://clients2.google.com');
  assert.equal(url.searchParams.get('x'), `id=${ID}&uc`);
  assert.equal(url.searchParams.get('prodversion'), '158.0.8127.107');
  assert.throws(() => crxDownloadUrl('../x', '1'), /not a Chrome Web Store extension ID/);

  const dir = await tempDir();
  try {
    const dest = path.join(dir, 'extensions', 'google-rank-checker');
    const archive = zip({
      'manifest.json': manifest('0.8.1'),
      'images/a.png': 'png',
      '_metadata/verified_contents.json': '{}',
    });
    const installed = await downloadExtension(ID, dest, { fetch: answer(crx(archive)) });
    assert.deepEqual(installed, { path: dest, name: 'Google rank checker', version: '0.8.1' });
    assert.deepEqual(await listing(dest), ['images', 'images/a.png', 'manifest.json']);

    await assert.rejects(downloadExtension(ID, dest, { fetch: answer(Buffer.from(''), 404) }), /HTTP 404/);
    await assert.rejects(
      downloadExtension(ID, dest, { fetch: answer(crx(zip({ 'a.txt': 'x' }))) }),
      /not an unpacked extension/,
    );
    assert.equal((await readExtensionFolder(dest)).version, '0.8.1', 'a failed download keeps the old copy');
    assert.deepEqual(await readdir(path.dirname(dest)), ['google-rank-checker'], 'nothing left behind');
  } finally {
    await removeTempDir(dir);
  }
});

test('copies the newest version from the Chrome profiles, skipping _metadata and leaving the source alone', async () => {
  const dir = await tempDir();
  try {
    const userData = path.join(dir, 'User Data');
    const versions = (profile: string) => `${profile}/Extensions/${ID}`;
    await writeFiles(userData, {
      [`${versions('Default')}/0.8.1_0/manifest.json`]: manifest('0.8.1'),
      [`${versions('Profile 2')}/0.10.0_0/manifest.json`]: manifest('0.10.0'),
      [`${versions('Profile 2')}/0.10.0_0/_metadata/computed_hashes.json`]: '{}',
      [`${versions('Profile 2')}/0.10.0_0/content.js`]: 'x',
      [`${versions('Profile 3')}/9.0_0/leftover.txt`]: 'no manifest here',
      'Local State': '{}',
    });
    const before = await listing(userData);
    const found = await findInChromeProfiles(ID, userData);
    assert.equal(found?.version, '0.10.0_0');
    assert.equal(found?.profile, 'Profile 2');

    const dest = path.join(dir, 'copy');
    const copied = await copyFromChromeProfiles(ID, dest, userData);
    assert.equal(copied?.version, '0.10.0');
    assert.deepEqual(await listing(dest), ['content.js', 'manifest.json']);
    // Replacing an earlier copy works, also from a chosen folder.
    await copyExtension(path.join(userData, 'Default', 'Extensions', ID, '0.8.1_0'), dest);
    assert.deepEqual(await listing(dest), ['manifest.json']);
    assert.deepEqual(await listing(userData), before);

    assert.equal(await copyFromChromeProfiles(ID, dest, path.join(dir, 'nowhere')), null);
  } finally {
    await removeTempDir(dir);
  }
});

test('refuses to replace a folder that is not an extension', async () => {
  const dir = await tempDir();
  try {
    await writeFiles(dir, { 'src/manifest.json': manifest('1.0'), 'precious/thesis.docx': 'years of work' });
    await assert.rejects(copyExtension(path.join(dir, 'src'), path.join(dir, 'precious')), /refusing to replace/);
    assert.equal(await readFile(path.join(dir, 'precious', 'thesis.docx'), 'utf8'), 'years of work');
    await assert.rejects(copyExtension(path.join(dir, 'precious'), path.join(dir, 'x')), /not an unpacked extension/);
    await assert.rejects(copyExtension(path.join(dir, 'src'), ''), /no destination folder/);
  } finally {
    await removeTempDir(dir);
  }
});

test('knows where Chrome keeps its profiles and orders versions numerically', () => {
  assert.equal(
    chromeUserDataDir({ LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local' }, 'win32'),
    'C:\\Users\\a\\AppData\\Local\\Google\\Chrome\\User Data',
  );
  assert.equal(chromeUserDataDir({}, 'win32'), null);
  assert.equal(chromeUserDataDir({ HOME: '/home/a' }, 'linux'), '/home/a/.config/google-chrome');
  assert.ok(compareVersions('0.10.0_0', '0.9.9_0') > 0);
  assert.ok(compareVersions('1.0_1', '1.0_0') > 0);
  assert.equal(compareVersions('1.0', '1.0.0'), 0);
});
