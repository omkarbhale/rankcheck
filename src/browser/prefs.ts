// The one preference rankcheck sets in its own worker profile: Chrome's "Preload pages" off.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

/** `net.network_prediction_options` value meaning "no preloading". */
export const NO_PRELOADING = 2;

const preferencesFile = (profileDir: string): string => path.join(profileDir, 'Default', 'Preferences');

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The parsed Preferences file. Missing or unreadable JSON gives {}, which is what Chrome would start from. */
async function readPreferences(profileDir: string): Promise<Record<string, unknown>> {
  let text: string;
  try {
    text = await readFile(preferencesFile(profileDir), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return isObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** Must run while no Chrome has the profile open: Chrome rewrites the file from memory. */
export async function disablePreloading(profileDir: string): Promise<void> {
  const prefs = await readPreferences(profileDir);
  prefs.net = { ...(isObject(prefs.net) ? prefs.net : {}), network_prediction_options: NO_PRELOADING };
  const file = preferencesFile(profileDir);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(`${file}.tmp`, JSON.stringify(prefs));
  await rename(`${file}.tmp`, file);
}

export async function readPreloadingPref(profileDir: string): Promise<number | null> {
  const { net } = await readPreferences(profileDir);
  const value = isObject(net) ? net.network_prediction_options : undefined;
  return typeof value === 'number' ? value : null;
}
