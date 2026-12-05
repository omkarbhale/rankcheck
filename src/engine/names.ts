// Screenshot file names: NNNN-p<page>-<slug>.jpg, with -a2, -a3 … when the name is already taken.
import type { ScreenshotFormat } from '../contracts/index.ts';

const MAX_SLUG = 40;

// Letters that Unicode decomposition leaves whole.
const FOLDS: Record<string, string> = {
  ß: 'ss',
  æ: 'ae',
  œ: 'oe',
  ø: 'o',
  đ: 'd',
  ð: 'd',
  þ: 'th',
  ł: 'l',
  ı: 'i',
};

/** ASCII-folded, lower case, `[a-z0-9-]` only, at most 40 characters. Empty for a keyword with no such letters. */
export function slugify(keyword: string): string {
  return keyword
    .toLowerCase()
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/[ßæœøđðþłı]/g, (c) => FOLDS[c] ?? c)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, MAX_SLUG)
    .replace(/-+$/, '');
}

/** The first free name for this row and page. `taken` reports whether a file name already exists. */
export function screenshotName(
  row: number,
  page: 1 | 2,
  keyword: string,
  format: ScreenshotFormat,
  taken: (name: string) => boolean,
): string {
  const slug = slugify(keyword);
  const stem = `${String(row).padStart(4, '0')}-p${page}${slug ? `-${slug}` : ''}`;
  const ext = format === 'png' ? 'png' : 'jpg';
  let name = `${stem}.${ext}`;
  for (let attempt = 2; taken(name); attempt++) name = `${stem}-a${attempt}.${ext}`;
  return name;
}
