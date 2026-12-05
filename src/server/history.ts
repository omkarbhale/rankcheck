// Reads history.csv (written by the metrics module) back as JSON rows. When its columns changed, later sessions are
// in history-<n>.csv, so those are read too, in order.
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { HistoryResponse } from '../contracts/index.ts';

/** RFC 4180: quoted fields may hold commas, quotes (doubled) and line breaks. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  const input = text.replace(/^﻿/, '');
  for (let i = 0; i < input.length; i++) {
    const char = input[i];
    if (quoted) {
      if (char !== '"') field += char;
      else if (input[i + 1] === '"') field += input[++i];
      else quoted = false;
    } else if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      row.push(field);
      field = '';
    } else if (char === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (char !== '\r') {
      field += char;
    }
  }
  if (field !== '' || row.length > 0) rows.push([...row, field]);
  return rows;
}

const NAME = /^history(?:-(\d+))?\.csv$/;

export async function readHistory(dir: string): Promise<HistoryResponse> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const files = names
    .flatMap((name) => {
      const match = NAME.exec(name);
      return match ? [{ name, n: Number(match[1] ?? 0) }] : [];
    })
    .sort((a, b) => a.n - b.n);
  const history: HistoryResponse = [];
  for (const { name } of files) {
    const [header, ...rows] = parseCsv(await readFile(path.join(dir, name), 'utf8'));
    if (!header) continue;
    for (const row of rows) {
      if (row.length === 1 && row[0] === '') continue;
      history.push(Object.fromEntries(header.map((column, i) => [column, row[i] ?? ''])));
    }
  }
  return history;
}
