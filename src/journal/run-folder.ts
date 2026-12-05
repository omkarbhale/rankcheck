// Run folders: one per run under `output.dir`, each described by its run.json.
import { mkdir, open, readdir, readFile, rename } from 'node:fs/promises';
import path from 'node:path';
import type { ColumnMap, Config } from '../contracts/index.ts';

export const RUN_INFO_FILE = 'run.json';
export const INPUT_DIR = 'input';
export const SCREENSHOT_DIR = 'screenshots';

const MAX_STEM_LENGTH = 80; // leaves room for the screenshot paths within Windows' 260 characters

/** Content of run.json. */
export interface RunInfo {
  runId: string;
  createdAt: string; // ISO-8601 UTC
  input: { fileName: string; sha256: string; sheet: string }; // sha256 of the input bytes, lower-case hex
  columns: ColumnMap;
  appVersion: string;
  config: Config; // effective settings when the run was created
}

export interface RunFolder {
  runId: string; // the folder's name
  folder: string;
}

export interface FoundRun {
  folder: string;
  info: RunInfo;
}

/** The file name without directory or extension, made safe to use in a Windows folder name. */
const stemOf = (fileName: string): string => {
  const base = fileName.split(/[\\/]/).at(-1)!;
  // posix: the directories are already gone, and on Windows `path.parse` would drop a leading 'a:' as a drive.
  const stem = path.posix
    .parse(base)
    .name.replace(/[<>:"|?*\u0000-\u001f]/g, '_')
    .slice(0, MAX_STEM_LENGTH)
    .trim();
  return stem === '' || /^\.+$/.test(stem) ? 'run' : stem;
};

/** `yyyy-mm-dd-hhmm` in local time, which is what the person looking at the folder expects. */
const stampOf = (at: Date): string => {
  const two = (n: number) => String(n).padStart(2, '0');
  const date = `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
  return `${date}-${two(at.getHours())}${two(at.getMinutes())}`;
};

/**
 * Creates `<outputDir>/<stem>-<yyyy-mm-dd-hhmm>` with its `input` and `screenshots` folders, adding `-2`, `-3`
 * and so on when the name is taken.
 */
export const createRunFolder = async (
  outputDir: string,
  inputFileName: string,
  now = new Date(),
): Promise<RunFolder> => {
  await mkdir(outputDir, { recursive: true });
  const name = `${stemOf(inputFileName)}-${stampOf(now)}`;
  for (let n = 1; ; n++) {
    const runId = n === 1 ? name : `${name}-${n}`;
    const folder = path.join(outputDir, runId);
    try {
      await mkdir(folder); // not recursive: fails if taken, so two callers never share a folder
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw error;
    }
    await mkdir(path.join(folder, INPUT_DIR));
    await mkdir(path.join(folder, SCREENSHOT_DIR));
    return { runId, folder };
  }
};

/** Writes run.json through a temporary file, so a crash leaves either the old content or the new. */
export const writeRunInfo = async (runFolder: string, info: RunInfo): Promise<void> => {
  const file = path.join(runFolder, RUN_INFO_FILE);
  const temporary = `${file}.tmp`;
  const handle = await open(temporary, 'w');
  try {
    await handle.writeFile(`${JSON.stringify(info, null, 2)}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temporary, file);
};

/** Reads run.json. Throws when it is missing, not JSON, or lacks the fields that identify a run. */
export const readRunInfo = async (runFolder: string): Promise<RunInfo> => {
  const file = path.join(runFolder, RUN_INFO_FILE);
  const info = JSON.parse(await readFile(file, 'utf8')) as Partial<RunInfo> | null;
  if (typeof info?.runId !== 'string' || typeof info.createdAt !== 'string' || typeof info.input?.sha256 !== 'string') {
    throw new Error(`${file}: not a rankcheck run description`);
  }
  return info as RunInfo;
};

/**
 * Every run directly under `outputDir`, newest first. Folders without a run.json are not runs. An unreadable
 * run.json is reported through `onWarning` and skipped. A missing `outputDir` holds no runs.
 */
export const listRuns = async (
  outputDir: string,
  onWarning: (message: string) => void = (message) => console.warn(message),
): Promise<FoundRun[]> => {
  let entries;
  try {
    entries = await readdir(outputDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const runs: FoundRun[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const folder = path.join(outputDir, entry.name);
    try {
      runs.push({ folder, info: await readRunInfo(folder) });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        onWarning(`skipping ${folder}: ${(error as Error).message}`);
      }
    }
  }
  return runs.sort(
    (a, b) =>
      b.info.createdAt.localeCompare(a.info.createdAt) ||
      b.info.runId.localeCompare(a.info.runId, 'en', { numeric: true }),
  );
};

/** The runs made from a workbook with this SHA-256, newest first: the resume candidates. */
export const findRunsByInputHash = async (
  outputDir: string,
  sha256: string,
  onWarning?: (message: string) => void,
): Promise<FoundRun[]> => (await listRuns(outputDir, onWarning)).filter((run) => run.info.input.sha256 === sha256);
