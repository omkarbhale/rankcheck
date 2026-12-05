// An .xlsx file is a zip. Its entry names tell what exceljs would silently drop.

const END_OF_DIRECTORY = 0x06054b50;
const DIRECTORY_ENTRY = 0x02014b50;

/** Entry names from the zip's central directory; null when the bytes are not a zip. */
export function zipEntryNames(bytes: Uint8Array): string[] | null {
  const zip = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // The end record is 22 bytes, followed by a comment of up to 65535 bytes.
  const lowest = Math.max(0, zip.length - 22 - 0xffff);
  let end = zip.length - 22;
  while (end >= lowest && zip.readUInt32LE(end) !== END_OF_DIRECTORY) end--;
  if (end < lowest) return null;

  const names: string[] = [];
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  for (let i = 0; i < count; i++) {
    if (at + 46 > zip.length || zip.readUInt32LE(at) !== DIRECTORY_ENTRY) break;
    const nameLength = zip.readUInt16LE(at + 28);
    names.push(zip.toString('utf8', at + 46, at + 46 + nameLength));
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  return names;
}

export function lostContentWarnings(entryNames: string[], fileName: string): string[] {
  const has = (...prefixes: string[]): boolean => entryNames.some((n) => prefixes.some((p) => n.startsWith(p)));
  const warnings: string[] = [];
  const lost = (what: string): number => warnings.push(`${what} will not be kept in the filled copy`);
  if (has('xl/charts/', 'xl/chartsheets/')) lost('Charts');
  if (has('xl/pivotTables/', 'xl/pivotCache/')) lost('Pivot tables');
  if (/\.xlsm$/i.test(fileName) || has('xl/vbaProject.bin')) lost('Macros');
  return warnings;
}
