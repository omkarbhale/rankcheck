// Just enough ZIP to write the release archive and to take node.exe out of the official Node.js one. No ZIP64, no
// encryption. Kept local so packaging needs no extra dependency and works the same on every platform.
import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';

const LOCAL_ENTRY = 0x04034b50;
const DIRECTORY_ENTRY = 0x02014b50;
const END_OF_DIRECTORY = 0x06054b50;
const UTF8_NAMES = 0x0800;
const DEFLATED = 8;
const VERSION = 20;

const dosTime = (date) => (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
const dosDate = (date) => ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();

/**
 * @param {{ name: string, data: Uint8Array }[]} entries Names are relative and use forward slashes.
 * @returns {Buffer} The archive.
 */
export function writeZip(entries, date = new Date()) {
  const files = [];
  const directory = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBytes = Buffer.from(name, 'utf8');
    const compressed = deflateRawSync(data, { level: 9 });

    // The fields that the local header and the directory entry share.
    const common = Buffer.alloc(26);
    common.writeUInt16LE(VERSION, 0);
    common.writeUInt16LE(UTF8_NAMES, 2);
    common.writeUInt16LE(DEFLATED, 4);
    common.writeUInt16LE(dosTime(date), 6);
    common.writeUInt16LE(dosDate(date), 8);
    common.writeUInt32LE(crc32(data), 10);
    common.writeUInt32LE(compressed.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(nameBytes.length, 22);

    const local = Buffer.alloc(4);
    local.writeUInt32LE(LOCAL_ENTRY, 0);
    files.push(local, common, nameBytes, compressed);

    const start = Buffer.alloc(6);
    start.writeUInt32LE(DIRECTORY_ENTRY, 0);
    start.writeUInt16LE(VERSION, 4);
    const rest = Buffer.alloc(14); // comment length, disk, attributes, then the local header's offset
    rest.writeUInt32LE(offset, 10);
    directory.push(start, common, rest, nameBytes);

    offset += local.length + common.length + nameBytes.length + compressed.length;
  }

  const directoryBytes = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(END_OF_DIRECTORY, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directoryBytes.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...files, directoryBytes, end]);
}

/**
 * One file of an archive. Only that entry is decompressed.
 *
 * @param {Buffer} zip
 * @param {string} wanted The entry's full name.
 * @returns {Buffer}
 */
export function readZipEntry(zip, wanted) {
  let end = zip.length - 22;
  while (end >= 0 && zip.readUInt32LE(end) !== END_OF_DIRECTORY) end--;
  if (end < 0) throw new Error('not a ZIP archive');

  let at = zip.readUInt32LE(end + 16);
  for (let i = zip.readUInt16LE(end + 10); i > 0; i--) {
    if (zip.readUInt32LE(at) !== DIRECTORY_ENTRY) throw new Error('corrupt ZIP directory');
    const nameLength = zip.readUInt16LE(at + 28);
    if (zip.toString('utf8', at + 46, at + 46 + nameLength) !== wanted) {
      at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
      continue;
    }
    const method = zip.readUInt16LE(at + 10);
    const crc = zip.readUInt32LE(at + 16);
    const size = zip.readUInt32LE(at + 24);
    const localAt = zip.readUInt32LE(at + 42);
    const dataAt = localAt + 30 + zip.readUInt16LE(localAt + 26) + zip.readUInt16LE(localAt + 28);
    const compressed = zip.subarray(dataAt, dataAt + zip.readUInt32LE(at + 20));
    if (method !== 0 && method !== DEFLATED) throw new Error(`unsupported ZIP compression method ${method}`);
    const data = method === 0 ? compressed : inflateRawSync(compressed);
    if (data.length !== size || crc32(data) !== crc) throw new Error(`corrupt ZIP entry: ${wanted}`);
    return data;
  }
  throw new Error(`not in the ZIP archive: ${wanted}`);
}
