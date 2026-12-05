// Reading config.toml: merge over the defaults, validate, and expand paths.
import os from 'node:os';
import path from 'node:path';
import { parse } from 'smol-toml';
import type { Config } from '../contracts/index.ts';
import { ConfigError } from '../contracts/index.ts';
import { parseActiveHours } from '../policy/hours.ts';
import { defaultConfig, type Field, FIELDS, ORDERED_PAIRS, SCHEMA } from './schema.ts';

/** What path expansion depends on. Tests pass their own to act as Windows or Linux. */
export interface PathContext {
  env: Record<string, string | undefined>;
  platform: NodeJS.Platform;
  homedir: string;
}

export const systemPathContext = (): PathContext => ({
  env: process.env,
  platform: process.platform,
  homedir: os.homedir(),
});

const pathModule = (context: PathContext) => (context.platform === 'win32' ? path.win32 : path.posix);

/** The value of an environment variable, with a fallback for the two that the defaults rely on. */
const variable = (name: string, context: PathContext): string | undefined => {
  const windows = context.platform === 'win32';
  // Variable names ignore case on Windows.
  const found = windows ? Object.keys(context.env).find((key) => key.toUpperCase() === name.toUpperCase()) : name;
  const value = found === undefined ? undefined : context.env[found];
  if (value) return value;
  switch (name.toUpperCase()) {
    case 'LOCALAPPDATA':
      return pathModule(context).join(context.homedir, ...(windows ? ['AppData', 'Local'] : ['.local', 'share']));
    case 'USERPROFILE':
      return context.homedir;
    default:
      return undefined;
  }
};

/**
 * Replaces `%VAR%` references and normalises the separators for the platform. A reference to a variable that is
 * not set is returned in `missing` and left as written.
 */
export const expandPath = (raw: string, context: PathContext): { path: string; missing: string[] } => {
  if (raw === '') return { path: '', missing: [] };
  const missing: string[] = [];
  // Backslashes come from the Windows-style defaults; elsewhere they are not separators.
  const template = context.platform === 'win32' ? raw : raw.replaceAll('\\', '/');
  const expanded = template.replace(/%([^%\\/]+)%/g, (reference, name: string) => {
    const value = variable(name, context);
    if (value === undefined) missing.push(name);
    return value ?? reference;
  });
  return { path: pathModule(context).normalize(expanded), missing };
};

/** `%LOCALAPPDATA%\rankcheck`: settings, profiles and history live here. */
export const appDataDir = (context: PathContext = systemPathContext()): string =>
  expandPath('%LOCALAPPDATA%\\rankcheck', context).path;

export const defaultConfigPath = (context: PathContext = systemPathContext()): string =>
  pathModule(context).join(appDataDir(context), 'config.toml');

export const isTable = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date);

const quoted = (values: readonly string[]) => values.map((value) => `"${value}"`).join(', ');

const rangeMessage = ({ min, max }: Field): string =>
  max === undefined ? `must be at least ${min}` : `must be between ${min} and ${max}`;

const hostname = /^(?=.{1,253}$)([a-z0-9-]+\.)+[a-z]{2,}$/i;

const stringProblem = (value: string, format: Field['format']): string | undefined => {
  if (format === 'non-empty' && value.trim() === '') return 'must not be empty';
  if (format === 'hostname' && !hostname.test(value)) {
    return 'must be a host name such as "www.google.co.in", without https:// or a path';
  }
  if (format === 'active-hours') {
    // The policy's own parser, so that what loads here is exactly what it can run with.
    try {
      parseActiveHours(value);
    } catch (error) {
      return (error as ConfigError).errors['pacing.active_hours'];
    }
  }
  return undefined;
};

/** What is wrong with a value for this entry, or undefined if nothing is. */
const problem = (value: unknown, entry: Field): string | undefined => {
  const strings = (items: unknown): items is string[] =>
    Array.isArray(items) && items.every((item) => typeof item === 'string');
  switch (entry.type) {
    case 'string':
      return typeof value === 'string' ? stringProblem(value, entry.format) : 'must be a string';
    case 'path':
      return typeof value === 'string' ? undefined : 'must be a path (a string)';
    case 'boolean':
      return typeof value === 'boolean' ? undefined : 'must be true or false';
    case 'integer':
    case 'number': {
      const whole = entry.type === 'integer';
      if (typeof value !== 'number' || !(whole ? Number.isSafeInteger(value) : Number.isFinite(value))) {
        return whole ? 'must be a whole number' : 'must be a number';
      }
      const outside = value < (entry.min ?? -Infinity) || value > (entry.max ?? Infinity);
      return outside ? rangeMessage(entry) : undefined;
    }
    case 'enum':
      return entry.values!.includes(value as string) ? undefined : `must be one of ${quoted(entry.values!)}`;
    case 'enum-list': {
      if (!strings(value) || !value.every((item) => entry.values!.includes(item))) {
        return `must be a list with items from ${quoted(entry.values!)}`;
      }
      return new Set(value).size === value.length ? undefined : 'must not list the same item twice';
    }
    case 'string-list':
      return strings(value) ? undefined : 'must be a list of strings';
    case 'path-list':
      return strings(value) && value.every((item) => item !== '') ? undefined : 'must be a list of non-empty paths';
    case 'string-table':
      return isTable(value) && Object.values(value).every((item) => typeof item === 'string')
        ? undefined
        : 'must be a table of strings, e.g. { pws = "0" }';
  }
};

type Sections = Record<string, Record<string, unknown>>;

const valueAt = (config: Config, dotted: string): unknown => {
  const [section, key] = dotted.split('.') as [string, string];
  return (config as unknown as Sections)[section]![key];
};

/** Every error of a complete config, keyed by dotted config key. */
export const validate = (config: Config, context: PathContext): Record<string, string> => {
  const errors: Record<string, string> = {};
  for (const [, , dotted, entry] of FIELDS) {
    const value = valueAt(config, dotted);
    let message = problem(value, entry);
    if (!message && (entry.type === 'path' || entry.type === 'path-list')) {
      const missing = [value as string | string[]].flat().flatMap((item) => expandPath(item, context).missing);
      if (missing.length > 0) message = `environment variable %${missing[0]}% is not set`;
    }
    if (message) errors[dotted] = message;
  }
  for (const [low, high] of ORDERED_PAIRS) {
    if (errors[low] || errors[high]) continue;
    const [min, max] = [valueAt(config, low) as number, valueAt(config, high) as number];
    if (min > max) errors[low] = `must not be greater than ${high} (${min} > ${max})`;
  }
  return errors;
};

export interface Merged {
  config: Config;
  /** Dotted names of keys and sections that the schema does not have. */
  unknown: string[];
  /** Sections that are not tables. Values are not checked here; see `validate`. */
  errors: Record<string, string>;
}

/**
 * Lays a partial config over a complete one, key by key. A key's value is replaced whole, arrays and
 * `google.extra_params` included.
 */
export const merge = (base: Config, patch: unknown): Merged => {
  const config = structuredClone(base) as unknown as Sections;
  const unknown: string[] = [];
  const errors: Record<string, string> = {};
  for (const [section, values] of Object.entries(isTable(patch) ? patch : {})) {
    if (values === undefined) continue;
    if (!Object.hasOwn(SCHEMA, section)) {
      unknown.push(section);
    } else if (!isTable(values)) {
      errors[section] = 'must be a table of settings';
    } else {
      for (const [key, value] of Object.entries(values)) {
        if (value === undefined) continue;
        if (!Object.hasOwn(SCHEMA[section as keyof Config], key)) unknown.push(`${section}.${key}`);
        else config[section]![key] = structuredClone(value);
      }
    }
  }
  return { config: config as unknown as Config, unknown, errors };
};

export const unknownKeyWarning = (key: string): string => `unknown setting "${key}" is ignored`;

export interface ParsedConfig {
  /** Complete and valid, with paths as written in the file. */
  config: Config;
  warnings: string[];
}

/** Parses the text of a config file. Throws `ConfigError`. */
export const parseConfig = (text: string, context: PathContext = systemPathContext()): ParsedConfig => {
  let table;
  try {
    table = parse(text.replace(/^﻿/, '')); // Notepad may write a byte order mark
  } catch (error) {
    throw new ConfigError({ 'config.toml': (error as Error).message });
  }
  const { config, unknown, errors } = merge(defaultConfig(), table);
  Object.assign(errors, validate(config, context));
  if (Object.keys(errors).length > 0) throw new ConfigError(errors);
  return { config, warnings: unknown.map(unknownKeyWarning) };
};

/** The effective settings: `%VAR%` references and empty paths expanded. */
export const resolveConfig = (raw: Config, context: PathContext = systemPathContext()): Config => {
  const config = structuredClone(raw) as unknown as Sections;
  const expand = (value: string) => expandPath(value, context).path;
  for (const [section, key, , entry] of FIELDS) {
    const value = config[section]![key];
    if (entry.type === 'path') config[section]![key] = expand((value as string) || (entry.emptyPath ?? ''));
    if (entry.type === 'path-list') config[section]![key] = (value as string[]).map(expand);
  }
  return config as unknown as Config;
};
