// The ConfigStore over config.toml, and the list of keys that may change during a run.
import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import type { Config, ConfigStore, ConfigUpdateOptions, DeepPartial, LiveKeys } from '../contracts/index.ts';
import { ConfigError } from '../contracts/index.ts';
import {
  defaultConfigPath,
  isTable,
  merge,
  parseConfig,
  type PathContext,
  resolveConfig,
  systemPathContext,
  unknownKeyWarning,
  validate,
} from './load.ts';
import { writeConfigFile } from './render.ts';
import { defaultConfig, FIELDS } from './schema.ts';

export const LIVE_KEYS: LiveKeys = Object.freeze(
  FIELDS.filter(([, , , entry]) => entry.live).map(([, , dotted]) => dotted),
);

export interface FileConfigStore extends ConfigStore {
  readonly path: string;
  /** Unknown keys met so far, for the log and the Settings screen. */
  readonly warnings: readonly string[];
}

export interface OpenConfigOptions {
  path?: string; // default: %LOCALAPPDATA%\rankcheck\config.toml
  context?: PathContext;
}

type Sections = Record<string, Record<string, unknown>>;

/** Opens config.toml, creating it with every default and comment if it does not exist. Throws `ConfigError`. */
export const openConfigStore = async (options: OpenConfigOptions = {}): Promise<FileConfigStore> => {
  const context = options.context ?? systemPathContext();
  const file = options.path ?? defaultConfigPath(context);

  let raw: Config; // as written in the file; paths are expanded only on the way out
  const warnings: string[] = [];
  try {
    const parsed = parseConfig(await readFile(file, 'utf8'), context);
    raw = parsed.config;
    warnings.push(...parsed.warnings);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    raw = defaultConfig();
    await writeConfigFile(file, raw);
  }

  let effective = resolveConfig(raw, context);
  const listeners = new Set<(next: Config, changedKeys: string[]) => void>();
  let saving: Promise<unknown> = Promise.resolve();

  return {
    path: file,
    warnings,

    get: () => structuredClone(effective),

    update(patch: DeepPartial<Config>, by: 'ui' | 'file', { runActive = false }: ConfigUpdateOptions = {}): Config {
      if (!isTable(patch)) throw new ConfigError({ config: 'must be a table of sections' });
      const { config: next, unknown, errors } = merge(raw, patch);
      // A value equal to the effective one changes nothing. This keeps "" and %VAR% paths as written when the
      // Settings screen sends back what it was given.
      for (const [section, key] of FIELDS) {
        const sent = (patch as unknown as Partial<Sections>)[section]?.[key];
        if (isDeepStrictEqual(sent, (effective as unknown as Sections)[section]![key])) {
          (next as unknown as Sections)[section]![key] = (raw as unknown as Sections)[section]![key];
        }
      }
      // A typo in the file is only worth a warning; from the UI it is a bug in the request.
      if (by === 'ui') for (const key of unknown) errors[key] = 'unknown setting';
      Object.assign(errors, validate(next, context));
      if (Object.keys(errors).length > 0) throw new ConfigError(errors);

      const resolved = resolveConfig(next, context);
      const changed = FIELDS.filter(
        ([section, key]) =>
          !isDeepStrictEqual(
            (resolved as unknown as Sections)[section]![key],
            (effective as unknown as Sections)[section]![key],
          ),
      ).map(([, , dotted]) => dotted);
      if (runActive) {
        const refused = changed.filter((key) => !LIVE_KEYS.includes(key));
        if (refused.length > 0) {
          throw new ConfigError(
            Object.fromEntries(refused.map((key) => [key, 'cannot be changed while a run is active'])),
          );
        }
      }

      if (by === 'file') warnings.push(...unknown.map(unknownKeyWarning));
      raw = next;
      effective = resolved;
      if (changed.length > 0) {
        for (const listener of listeners) listener(structuredClone(effective), [...changed]);
      }
      return structuredClone(effective);
    },

    onChange(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },

    save() {
      // One write at a time, since they share the temporary file.
      const write = saving.then(() => writeConfigFile(file, raw));
      saving = write.catch(() => {});
      return write;
    },
  };
};
