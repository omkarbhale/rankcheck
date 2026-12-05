// Writing config.toml: the whole file is regenerated from the schema, so its comments survive every save.
import { mkdir, open, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import type { Config } from '../contracts/index.ts';
import { type Field, FIELDS } from './schema.ts';

const HEADER = [
  '# rankcheck settings. A missing setting takes its default.',
  '# The Settings screen rewrites this whole file, so comments or settings of your own are not kept.',
  '# Paths may use %LOCALAPPDATA%, %USERPROFILE% and other %VAR% references. Write a Windows path in single',
  "# quotes ('C:\\Tools\\chrome.exe') or double its backslashes.",
];

const COMMENT_WIDTH = 110;

const wrap = (text: string): string[] => {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(' ')) {
    if (line !== '' && line.length + 1 + word.length > COMMENT_WIDTH) {
      lines.push(line);
      line = word;
    } else {
      line = line === '' ? word : `${line} ${word}`;
    }
  }
  return [...lines, line].map((part) => `# ${part}`);
};

const tomlString = (value: string): string => {
  // A literal string where it avoids escaping, as for CSS selectors.
  if (value.includes('"') && !/['\u0000-\u001f\u007f]/.test(value)) return `'${value.toWellFormed()}'`;
  return JSON.stringify(value.toWellFormed()).replaceAll('\u007f', '\\u007f');
};

const tomlKey = (key: string): string => (/^[A-Za-z0-9_-]+$/.test(key) ? key : tomlString(key));

const tomlValue = (value: unknown): string => {
  if (typeof value === 'string') return tomlString(value);
  if (Array.isArray(value)) return `[${value.map(tomlValue).join(', ')}]`;
  if (typeof value === 'object' && value !== null) {
    const pairs = Object.entries(value).map(([key, item]) => `${tomlKey(key)} = ${tomlValue(item)}`);
    return pairs.length === 0 ? '{}' : `{ ${pairs.join(', ')} }`;
  }
  return String(value);
};

const limits = ({ type, values, min, max }: Field): string => {
  if (type === 'enum' || type === 'enum-list') return ` Values: ${values!.map((v) => `"${v}"`).join(', ')}.`;
  if (max !== undefined) return ` Range: ${min} to ${max}.`;
  return '';
};

/** The text of config.toml for these settings (paths as written, not expanded). */
export const renderConfig = (config: Config): string => {
  const sections = config as unknown as Record<string, Record<string, unknown>>;
  const lines = [...HEADER];
  let current = '';
  for (const [section, key, , entry] of FIELDS) {
    if (section !== current) {
      current = section;
      lines.push('', `[${section}]`);
      if (entry.live) lines.push('# These settings can be changed during a run and apply from the next search.');
    }
    lines.push(...wrap(`${entry.description}${limits(entry)}`), `${key} = ${tomlValue(sections[section]![key])}`);
  }
  return `${lines.join('\n')}\n`;
};

/** Writes a temporary file next to the target and renames it, so a crash leaves the old file or the new one. */
export const writeConfigFile = async (file: string, config: Config): Promise<void> => {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp`;
  try {
    const handle = await open(temporary, 'w');
    try {
      await handle.writeFile(renderConfig(config));
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
};
