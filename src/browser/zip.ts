// Just enough ZIP reading to unpack a Chrome extension package: stored and deflated entries, no ZIP64, no
// encryption. Kept local so unpacking needs no extra dependency.
import { crc32, inflateRawSync } from 'node:zlib';

export interface ZipEntry {
  /** Forward-slash relative path, checked to stay inside the destination. */
  name: string;
  data: Buffer;
}

const END_OF_DIRECTORY = 0x06054b50;
const DIRECTORY_ENTRY = 0x02014b50;
const LOCAL_ENTRY = 0x04034b50;
const MAX_TOTAL_BYTES = 100 * 1024 * 1024;

const isUnsafeName = (name: string): boolean =>
  name.startsWith('/') || /[\\:\0]/.test(name) || name.split('/').some((part) => part === '..');

function findEndOfDirectory(zip: Buffer): number {
  const lowest = Math.max(0, zip.length - 22 - 0xffff);
  for (let at = zip.length - 22; at >= lowest; at--) {
    if (zip.readUInt32LE(at) === END_OF_DIRECTORY) return at;
  }
  throw new Error('not a ZIP archive');
}

/** All file entries of the archive. Directory entries are left out. */
export function readZip(zip: Buffer): ZipEntry[] {
  const end = findEndOfDirectory(zip);
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  const entries: ZipEntry[] = [];
  let total = 0;
  for (let i = 0; i < count; i++) {
    if (zip.readUInt32LE(at) !== DIRECTORY_ENTRY) throw new Error('corrupt ZIP directory');
    const method = zip.readUInt16LE(at + 10);
    const crc = zip.readUInt32LE(at + 16);
    const compressedSize = zip.readUInt32LE(at + 20);
    const size = zip.readUInt32LE(at + 24);
    const nameLength = zip.readUInt16LE(at + 28);
    const localAt = zip.readUInt32LE(at + 42);
    const name = zip.toString('utf8', at + 46, at + 46 + nameLength);
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);

    if (name.endsWith('/')) continue;
    if (isUnsafeName(name)) throw new Error(`unsafe path in ZIP archive: ${name}`);
    total += size;
    if (total > MAX_TOTAL_BYTES) throw new Error('ZIP archive is too large');

    if (zip.readUInt32LE(localAt) !== LOCAL_ENTRY) throw new Error(`corrupt ZIP entry: ${name}`);
    const dataAt = localAt + 30 + zip.readUInt16LE(localAt + 26) + zip.readUInt16LE(localAt + 28);
    const compressed = zip.subarray(dataAt, dataAt + compressedSize);
    let data: Buffer;
    if (method === 0) data = compressed;
    else if (method === 8) data = inflateRawSync(compressed, { maxOutputLength: size + 1 });
    else throw new Error(`unsupported ZIP compression method ${method}: ${name}`);
    if (data.length !== size || crc32(data) !== crc) throw new Error(`corrupt ZIP entry: ${name}`);
    entries.push({ name, data });
  }
  return entries;
}
