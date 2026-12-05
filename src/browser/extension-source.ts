// Gets an unpacked copy of the friend's rank extension: from their own Chrome profiles (read only), from the
// Web Store, or from a folder they choose. The setup screen decides which; nothing here runs on its own.
import { cp, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { readZip } from './zip.ts';

export interface ExtensionFolder {
  path: string;
  name: string;
  version: string;
}

export interface ProfileExtension {
  path: string;
  version: string;
  profile: string;
}

const STORE_ID = /^[a-p]{32}$/;
const MAX_CRX_BYTES = 50 * 1024 * 1024;
/** Web Store bookkeeping that Chrome deletes from an unpacked folder on first load. */
const METADATA = '_metadata';

function checkStoreId(storeId: string): void {
  if (!STORE_ID.test(storeId)) throw new Error(`not a Chrome Web Store extension ID: ${storeId}`);
}

/** `%LOCALAPPDATA%\Google\Chrome\User Data`, or the platform's usual place. */
export function chromeUserDataDir(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (platform === 'win32') {
    return env.LOCALAPPDATA ? path.win32.join(env.LOCALAPPDATA, 'Google', 'Chrome', 'User Data') : null;
  }
  if (!env.HOME) return null;
  return platform === 'darwin'
    ? path.posix.join(env.HOME, 'Library', 'Application Support', 'Google', 'Chrome')
    : path.posix.join(env.HOME, '.config', 'google-chrome');
}

/** Validates a folder as an unpacked extension. This is also the "choose a folder" route. */
export async function readExtensionFolder(dir: string): Promise<ExtensionFolder> {
  let manifest: { name?: unknown; version?: unknown };
  try {
    manifest = JSON.parse((await readFile(path.join(dir, 'manifest.json'), 'utf8')).replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new Error(`not an unpacked extension (no readable manifest.json): ${dir}`, { cause: error });
  }
  if (typeof manifest.name !== 'string' || typeof manifest.version !== 'string') {
    throw new Error(`manifest.json has no name or version: ${dir}`);
  }
  return { path: dir, name: manifest.name, version: manifest.version };
}

async function subdirectories(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EPERM' || code === 'EACCES') return [];
    throw error;
  }
}

/** Compares version folder names such as `0.8.1_0` and `0.10_0`. */
export function compareVersions(a: string, b: string): number {
  const left = a.split(/[._]/).map(Number);
  const right = b.split(/[._]/).map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const difference = (left[i] || 0) - (right[i] || 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/** The newest installed copy of the extension across every profile of the given user data folder, or null. */
export async function findInChromeProfiles(storeId: string, userDataDir: string): Promise<ProfileExtension | null> {
  checkStoreId(storeId);
  let newest: ProfileExtension | null = null;
  for (const profile of await subdirectories(userDataDir)) {
    const versions = path.join(userDataDir, profile, 'Extensions', storeId);
    for (const version of await subdirectories(versions)) {
      if (newest && compareVersions(version, newest.version) <= 0) continue;
      const folder = path.join(versions, version);
      // A half-removed version folder has no manifest; skip it.
      if (await readExtensionFolder(folder).catch(() => null)) newest = { path: folder, version, profile };
    }
  }
  return newest;
}

/**
 * Builds the new copy beside `dest` and swaps it in. `dest` is replaced only when it is empty or already holds an
 * extension, so a mistyped `extension.path` cannot destroy an unrelated folder.
 */
async function installInto(dest: string, fill: (staging: string) => Promise<void>): Promise<ExtensionFolder> {
  if (!dest) throw new Error('no destination folder for the extension copy');
  const target = path.resolve(dest);
  const existing = await readdir(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (existing && existing.length > 0 && !existing.includes('manifest.json')) {
    throw new Error(`refusing to replace a folder that does not hold an extension: ${target}`);
  }
  await mkdir(path.dirname(target), { recursive: true });
  const staging = await mkdtemp(`${target}.new-`);
  try {
    await fill(staging);
    const { name, version } = await readExtensionFolder(staging);
    if (existing) {
      const old = `${staging}.old`;
      await rename(target, old);
      await rename(staging, target);
      await rm(old, { recursive: true, force: true });
    } else {
      await rename(staging, target);
    }
    return { path: target, name, version };
  } finally {
    await rm(staging, { recursive: true, force: true }); // already renamed away on success
  }
}

/** Copies an unpacked extension folder to `dest`, leaving `_metadata` out. The source is only read. */
export async function copyExtension(source: string, dest: string): Promise<ExtensionFolder> {
  await readExtensionFolder(source);
  const metadata = path.resolve(source, METADATA);
  return installInto(dest, (staging) =>
    cp(source, staging, { recursive: true, filter: (from) => path.resolve(from) !== metadata }),
  );
}

/** Returns the ZIP archive inside a CRX3 file. */
export function stripCrx3Header(crx: Buffer): Buffer {
  if (crx.length < 12 || crx.toString('latin1', 0, 4) !== 'Cr24') throw new Error('not a CRX file');
  const version = crx.readUInt32LE(4);
  if (version !== 3) throw new Error(`unsupported CRX version ${version}`);
  const zipAt = 12 + crx.readUInt32LE(8);
  if (zipAt >= crx.length) throw new Error('truncated CRX file');
  return crx.subarray(zipAt);
}

/** The Web Store's update endpoint. `prodversion` makes it serve the package current Chrome would get. */
export function crxDownloadUrl(storeId: string, chromeVersion: string): string {
  checkStoreId(storeId);
  return (
    'https://clients2.google.com/service/update2/crx?response=redirect' +
    `&prodversion=${encodeURIComponent(chromeVersion)}&acceptformat=crx3&x=id%3D${storeId}%26uc`
  );
}

/** Downloads the package and unpacks it into `dest`. Call only after the person asked for it. */
export async function downloadExtension(
  storeId: string,
  dest: string,
  options: { chromeVersion?: string; fetch?: typeof fetch } = {},
): Promise<ExtensionFolder> {
  const url = crxDownloadUrl(storeId, options.chromeVersion || '158.0.0.0');
  const response = await (options.fetch ?? fetch)(url, { signal: AbortSignal.timeout(60_000) });
  if (response.status !== 200) throw new Error(`the Web Store download failed with HTTP ${response.status}`);
  const crx = Buffer.from(await response.arrayBuffer());
  if (crx.length > MAX_CRX_BYTES) throw new Error('the downloaded package is too large');
  const entries = readZip(stripCrx3Header(crx)).filter((entry) => !entry.name.startsWith(`${METADATA}/`));
  return installInto(dest, async (staging) => {
    for (const entry of entries) {
      const file = path.join(staging, ...entry.name.split('/'));
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, entry.data);
    }
  });
}

/** Copies the newest copy found in the person's own Chrome profiles. Null when they do not have it. */
export async function copyFromChromeProfiles(
  storeId: string,
  dest: string,
  userDataDir: string | null = chromeUserDataDir(),
): Promise<ExtensionFolder | null> {
  const found = userDataDir ? await findInChromeProfiles(storeId, userDataDir) : null;
  return found ? copyExtension(found.path, dest) : null;
}
