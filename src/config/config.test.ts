import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { parse } from 'smol-toml';
import { type Config, ConfigError, type DeepPartial } from '../contracts/index.ts';
import {
  appDataDir,
  defaultConfig,
  defaultConfigPath,
  expandPath,
  FIELDS,
  LIVE_KEYS,
  openConfigStore,
  parseConfig,
  type PathContext,
  renderConfig,
  resolveConfig,
  SCHEMA,
  validate,
} from './index.ts';

const linux: PathContext = { env: {}, platform: 'linux', homedir: '/home/sam' };
const windows: PathContext = {
  env: { LocalAppData: 'C:\\Users\\Sam\\AppData\\Local', USERPROFILE: 'C:\\Users\\Sam' },
  platform: 'win32',
  homedir: 'C:\\Users\\Sam',
};

const configDoc = await readFile(new URL('../../docs/config.md', import.meta.url), 'utf8');

/** A config file path in a fresh temporary folder, removed with exactly what a store can leave in it. */
const tempConfig = async (t: TestContext, content?: string): Promise<string> => {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'rankcheck-config-'));
  const file = path.join(folder, 'config.toml');
  t.after(async () => {
    await rm(file, { force: true });
    await rmdir(folder);
  });
  if (content !== undefined) await writeFile(file, content);
  return file;
};

const errorsOf = (action: () => unknown): Record<string, string> => {
  try {
    action();
  } catch (error) {
    assert.ok(error instanceof ConfigError, `expected a ConfigError, got ${error}`);
    return error.errors;
  }
  return assert.fail('expected a ConfigError');
};

test('the schema defaults equal the TOML block of docs/config.md', () => {
  const block = /## Complete default file\s+```toml\n([\s\S]*?)```/.exec(configDoc.replaceAll('\r\n', '\n'));
  assert.ok(block, 'docs/config.md has a default file block');
  const documented = parse(block[1]!);
  assert.deepEqual(defaultConfig(), JSON.parse(JSON.stringify(documented)));
  // Same sections and keys in the same order, so a generated file reads like the documented one.
  assert.deepEqual(
    FIELDS.map(([, , dotted]) => dotted),
    Object.entries(documented).flatMap(([section, keys]) => Object.keys(keys as object).map((k) => `${section}.${k}`)),
  );
});

test('LIVE_KEYS are the keys of the sections that docs/config.md marks live', () => {
  const sections = [...configDoc.matchAll(/^### `\[(\w+)\]` \(live\)/gm)].map((match) => match[1] as keyof Config);
  assert.deepEqual(
    [...LIVE_KEYS],
    sections.flatMap((section) => Object.keys(SCHEMA[section]).map((key) => `${section}.${key}`)),
  );
  assert.ok(LIVE_KEYS.includes('pacing.min_gap_s'));
  assert.ok(!LIVE_KEYS.includes('google.domain'));
});

test('every default is valid', () => {
  assert.deepEqual(validate(defaultConfig(), linux), {});
  assert.deepEqual(validate(defaultConfig(), windows), {});
});

test('first run creates the file with every default and comment, and it round-trips', async (t) => {
  const file = await tempConfig(t);
  const store = await openConfigStore({ path: file, context: linux });
  const text = await readFile(file, 'utf8');
  assert.equal(text, renderConfig(defaultConfig()));
  assert.deepEqual(parseConfig(text, linux), { config: defaultConfig(), warnings: [] });
  for (const [, key, , entry] of FIELDS) {
    assert.match(text, new RegExp(`^# .*\\n${key} = `, 'm'), `${key} has a comment`);
    assert.ok(text.replaceAll('\n# ', ' ').includes(entry.description), `${key} is described`);
  }
  assert.deepEqual(store.get(), resolveConfig(defaultConfig(), linux));
  assert.deepEqual(store.warnings, []);

  await store.save();
  assert.equal(await readFile(file, 'utf8'), text);
});

test('first run creates missing folders at the default location', async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'rankcheck-home-'));
  const context: PathContext = { env: { LOCALAPPDATA: home }, platform: process.platform, homedir: home };
  const file = defaultConfigPath(context);
  t.after(async () => {
    await unlink(file);
    await rmdir(path.dirname(file));
    await rmdir(home);
  });
  assert.equal(file, path.join(home, 'rankcheck', 'config.toml'));
  assert.equal((await openConfigStore({ context })).path, file);
  assert.equal(await readFile(file, 'utf8'), renderConfig(defaultConfig()));
});

test('awkward strings survive rendering and parsing', () => {
  const config = defaultConfig();
  config.google.extra_params = { pws: '0', 'a key': 'say "hi"', it: 'it\'s "quoted"' };
  config.output.not_found_value = 'line\nbreak\ttab \\ \u007f é';
  config.chrome.path = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  config.chrome.extra_args = ['--a="b"', '--c'];
  config.extension.extra_paths = ['%USERPROFILE%\\ext'];
  config.captcha.backoff_factor = 2.25;
  assert.deepEqual(parseConfig(renderConfig(config), windows).config, config);
});

test('a partial file is merged over the defaults and is left as it was', async (t) => {
  const content = [
    '# my own note',
    '[google]',
    'domain = "www.google.co.in"',
    'extra_params = { pws = "0" }',
    '[pacing]',
    'min_gap_s = 15.5',
    '[output]',
    'added_columns = ["status"]',
  ].join('\r\n');
  const file = await tempConfig(t, `\uFEFF${content}`);
  const config = (await openConfigStore({ path: file, context: linux })).get();
  const expected = defaultConfig();
  expected.google.domain = 'www.google.co.in';
  expected.google.extra_params = { pws: '0' };
  expected.pacing.min_gap_s = 15.5;
  expected.output.added_columns = ['status'];
  assert.deepEqual(config, resolveConfig(expected, linux));
  assert.equal(await readFile(file, 'utf8'), `\uFEFF${content}`);
});

test('unknown keys and sections are warnings, not errors', () => {
  const { config, warnings } = parseConfig(
    'top = 1\n[pacing]\nmin_gap = 3\nconstructor = 1\n[nonsense]\na = 1\n[google.extra]\nb = 2\n',
    linux,
  );
  assert.deepEqual(config, defaultConfig());
  assert.deepEqual(
    warnings,
    ['top', 'pacing.min_gap', 'pacing.constructor', 'nonsense', 'google.extra'].map(
      (key) => `unknown setting "${key}" is ignored`,
    ),
  );
});

test('a TOML syntax error is reported against the file', () => {
  const errors = errorsOf(() => parseConfig('[google]\ndomain = ', linux));
  assert.deepEqual(Object.keys(errors), ['config.toml']);
  assert.match(errors['config.toml']!, /TOML/);
});

test('an invalid file is not replaced', async (t) => {
  const file = await tempConfig(t, '[concurrency]\ntabs = 9\n');
  await assert.rejects(openConfigStore({ path: file, context: linux }), ConfigError);
  assert.equal(await readFile(file, 'utf8'), '[concurrency]\ntabs = 9\n');
});

/** A value of the wrong type for each kind of entry. */
const wrongType = {
  string: [1, 'must be a string'],
  path: [false, 'must be a path (a string)'],
  boolean: ['yes', 'must be true or false'],
  integer: [1.5, 'must be a whole number'],
  number: ['12', 'must be a number'],
  enum: ['nope', 'must be one of'],
  'enum-list': [['nope'], 'must be a list with items from'],
  'string-list': [[1], 'must be a list of strings'],
  'path-list': ['x', 'must be a list of non-empty paths'],
  'string-table': [{ a: 1 }, 'must be a table of strings'],
} as const;

test('every key rejects a value of the wrong type, with its own message', () => {
  for (const [section, key, dotted, entry] of FIELDS) {
    const [value, message] = wrongType[entry.type];
    const config = defaultConfig() as unknown as Record<string, Record<string, unknown>>;
    config[section]![key] = value;
    const errors = validate(config as unknown as Config, linux);
    assert.deepEqual(Object.keys(errors), [dotted]);
    assert.ok(errors[dotted]!.startsWith(message), `${dotted}: ${errors[dotted]}`);
  }
});

test('every range is enforced at both ends', () => {
  let checked = 0;
  for (const [section, key, dotted, entry] of FIELDS) {
    for (const [limit, beyond] of [
      [entry.min, -1],
      [entry.max, 1],
    ] as const) {
      if (limit === undefined) continue;
      checked++;
      const errorFor = (value: number) => {
        const config = defaultConfig() as unknown as Record<string, Record<string, unknown>>;
        config[section]![key] = value;
        return validate(config as unknown as Config, linux)[dotted];
      };
      assert.match(errorFor(limit + beyond)!, /must be (at least|between)/, dotted);
      // The limit itself passes, unless it breaks the order of a min/max pair.
      assert.doesNotMatch(errorFor(limit) ?? '', /must be (at least|between)/, dotted);
    }
  }
  assert.ok(checked > 30);
});

test('the ranges that docs/config.md states', () => {
  const errors = errorsOf(() =>
    parseConfig(
      [
        '[input]\nheader_row = 0',
        '[output]\nsave_every_rows = 0\nsave_every_s = 9',
        '[concurrency]\ntabs = 5',
        '[captcha]\nbackoff_factor = 0.9',
        '[screenshot]\nquality = 101',
        '[retry]\nmax_attempts = 0',
      ].join('\n'),
      linux,
    ),
  );
  assert.deepEqual(errors, {
    'input.header_row': 'must be at least 1',
    'output.save_every_rows': 'must be at least 1',
    'output.save_every_s': 'must be at least 10',
    'concurrency.tabs': 'must be between 1 and 4',
    'captcha.backoff_factor': 'must be at least 1',
    'screenshot.quality': 'must be between 1 and 100',
    'retry.max_attempts': 'must be at least 1',
  });
});

test('special formats, non-finite numbers, duplicates, empty items and non-table sections', () => {
  const errors = errorsOf(() =>
    parseConfig(
      [
        'log = 3',
        '[google]\ndomain = "https://www.google.com/"',
        '[output]\nadded_columns = ["page", "page"]',
        '[extension]\nstore_id = " "\nextra_paths = [""]',
        '[serp]\nresult_selector = ""',
        '[pacing]\nmax_gap_s = inf\nactive_hours = "8-18"',
        '[captcha]\ncooldown_max_s = nan',
      ].join('\n'),
      linux,
    ),
  );
  assert.deepEqual(errors, {
    log: 'must be a table of settings',
    'google.domain': 'must be a host name such as "www.google.co.in", without https:// or a path',
    'output.added_columns': 'must not list the same item twice',
    'extension.store_id': 'must not be empty',
    'extension.extra_paths': 'must be a list of non-empty paths',
    'serp.result_selector': 'must not be empty',
    'pacing.max_gap_s': 'must be a number',
    'pacing.active_hours': 'expected a time window such as "08:30-18:30", or ""',
    'captcha.cooldown_max_s': 'must be a number',
  });
});

test('active hours', () => {
  const check = (value: string) => parseConfig(`[pacing]\nactive_hours = "${value}"`, linux);
  for (const value of ['', '08:30-18:30', '22:00-06:00', '9:00-10:00', '08:00-24:00']) check(value);
  for (const value of ['08:30', '24:00-06:00', '08:60-09:00', '09:00-09:00', '8-18']) {
    assert.throws(() => check(value), ConfigError, value);
  }
});

test('a minimum above its maximum is an error', () => {
  const errors = errorsOf(() =>
    parseConfig(
      [
        '[pacing]\nmin_gap_s = 31\npage2_max_gap_s = 3\nbreak_every_min = 81\nbreak_max_s = 100',
        '[captcha]\ncooldown_min_s = 200',
      ].join('\n'),
      linux,
    ),
  );
  assert.deepEqual(errors, {
    'pacing.min_gap_s': 'must not be greater than pacing.max_gap_s (31 > 30)',
    'pacing.page2_min_gap_s': 'must not be greater than pacing.page2_max_gap_s (4 > 3)',
    'pacing.break_every_min': 'must not be greater than pacing.break_every_max (81 > 80)',
    'pacing.break_min_s': 'must not be greater than pacing.break_max_s (120 > 100)',
    'captcha.cooldown_min_s': 'must not be greater than captcha.cooldown_max_s (200 > 180)',
  });
});

test('%LOCALAPPDATA% and %USERPROFILE% expand on Windows', () => {
  const config = resolveConfig(defaultConfig(), windows);
  assert.equal(config.output.dir, 'C:\\Users\\Sam\\Documents\\rankcheck');
  assert.equal(config.extension.path, 'C:\\Users\\Sam\\AppData\\Local\\rankcheck\\extensions\\google-rank-checker');
  assert.equal(config.chrome.profile_dir, 'C:\\Users\\Sam\\AppData\\Local\\rankcheck\\worker-profile');
  assert.equal(config.chrome.path, '', 'stays empty: the browser module auto-detects');
  assert.equal(appDataDir(windows), 'C:\\Users\\Sam\\AppData\\Local\\rankcheck');
  assert.equal(defaultConfigPath(windows), 'C:\\Users\\Sam\\AppData\\Local\\rankcheck\\config.toml');
});

test('without the Windows variables, Linux falls back to ~/.local/share and the home folder', () => {
  const config = resolveConfig(defaultConfig(), linux);
  assert.equal(config.output.dir, '/home/sam/Documents/rankcheck');
  assert.equal(config.extension.path, '/home/sam/.local/share/rankcheck/extensions/google-rank-checker');
  assert.equal(config.chrome.profile_dir, '/home/sam/.local/share/rankcheck/worker-profile');
  assert.equal(defaultConfigPath(linux), '/home/sam/.local/share/rankcheck/config.toml');
});

test('other %VAR% references expand in every path, and only in paths', () => {
  const context: PathContext = { ...linux, env: { TOOLS: '/opt/tools' } };
  const raw = defaultConfig();
  raw.output.dir = '';
  raw.chrome.path = '%TOOLS%/chrome';
  raw.extension.extra_paths = ['%TOOLS%\\one', '/two'];
  raw.output.not_found_value = '%TOOLS%';
  const config = resolveConfig(raw, context);
  assert.equal(config.output.dir, '/home/sam/Documents/rankcheck', 'an empty output.dir takes the default');
  assert.equal(config.chrome.path, '/opt/tools/chrome');
  assert.deepEqual(config.extension.extra_paths, ['/opt/tools/one', '/two']);
  assert.equal(config.output.not_found_value, '%TOOLS%');
  assert.deepEqual(expandPath('%programfiles(x86)%\\x', { ...windows, env: { 'ProgramFiles(x86)': 'C:\\P' } }), {
    path: 'C:\\P\\x',
    missing: [],
  });
});

test('a reference to an unset variable is an error for that key', () => {
  const errors = errorsOf(() => parseConfig("[chrome]\npath = '%NOPE%\\chrome.exe'", windows));
  assert.deepEqual(errors, { 'chrome.path': 'environment variable %NOPE% is not set' });
});

test('update validates, applies and reports the changed keys', async (t) => {
  const store = await openConfigStore({ path: await tempConfig(t), context: linux });
  const seen: [Config, string[]][] = [];
  const unsubscribe = store.onChange((next, keys) => seen.push([next, keys]));

  const next = store.update({ pacing: { min_gap_s: 20 }, concurrency: { tabs: 2 } }, 'ui');
  assert.equal(next.pacing.min_gap_s, 20);
  assert.equal(next.pacing.max_gap_s, 30);
  assert.deepEqual(store.get(), next);
  assert.deepEqual(seen, [[next, ['pacing.min_gap_s', 'concurrency.tabs']]]);

  store.update({ pacing: { min_gap_s: 20 } }, 'ui');
  assert.equal(seen.length, 1, 'no change, no call');

  assert.deepEqual(
    errorsOf(() => store.update({ pacing: { min_gap_s: 40 }, concurrency: { tabs: 3 } }, 'ui')),
    {
      'pacing.min_gap_s': 'must not be greater than pacing.max_gap_s (40 > 30)',
    },
  );
  assert.equal(store.get().concurrency.tabs, 2, 'a rejected update changes nothing');

  unsubscribe();
  store.update({ concurrency: { tabs: 1 } }, 'ui');
  assert.equal(seen.length, 1);
});

test('update replaces lists and tables whole, and get returns a copy', async (t) => {
  const store = await openConfigStore({ path: await tempConfig(t), context: linux });
  store.update({ google: { extra_params: { pws: '0', nfpr: '1' } }, output: { added_columns: ['page'] } }, 'ui');
  store.update({ google: { extra_params: { nfpr: '1' } } }, 'ui');
  assert.deepEqual(store.get().google.extra_params, { nfpr: '1' });
  assert.deepEqual(store.get().output.added_columns, ['page']);
  store.get().output.added_columns.push('notes');
  assert.deepEqual(store.get().output.added_columns, ['page']);
});

test('unknown keys in an update are errors from the UI and warnings from the file', async (t) => {
  const store = await openConfigStore({ path: await tempConfig(t), context: linux });
  const patch = { pacing: { min_gap: 1 } } as DeepPartial<Config>;
  assert.deepEqual(
    errorsOf(() => store.update(patch, 'ui')),
    { 'pacing.min_gap': 'unknown setting' },
  );
  store.update(patch, 'file');
  assert.deepEqual(store.warnings, ['unknown setting "pacing.min_gap" is ignored']);
  assert.throws(() => store.update(null as unknown as DeepPartial<Config>, 'ui'), ConfigError);
});

test('while a run is active, only live keys may change', async (t) => {
  const store = await openConfigStore({ path: await tempConfig(t), context: linux });
  const running = { runActive: true };
  assert.equal(store.update({ captcha: { storm_count: 4 } }, 'ui', running).captcha.storm_count, 4);

  const patch = { google: { hl: 'de' }, screenshot: { quality: 50 }, pacing: { min_gap_s: 13 } };
  assert.deepEqual(
    errorsOf(() => store.update(patch, 'ui', running)),
    {
      'google.hl': 'cannot be changed while a run is active',
      'screenshot.quality': 'cannot be changed while a run is active',
    },
  );
  assert.equal(store.get().pacing.min_gap_s, 12);

  // Sending back everything, as the Settings screen may, is fine when only live values differ.
  const whole = store.get();
  whole.pacing.max_gap_s = 45;
  assert.equal(store.update(whole, 'ui', running).pacing.max_gap_s, 45);

  assert.equal(store.update(patch, 'ui', { runActive: false }).google.hl, 'de');
});

test('save regenerates the file with comments and keeps paths as written', async (t) => {
  const file = await tempConfig(t, '[canary]\nkeyword = "acme"\nold_key = 1\n');
  const store = await openConfigStore({ path: file, context: linux });

  // The Settings screen gets expanded paths and may send them straight back.
  const whole = store.get();
  whole.screenshot.quality = 55;
  store.update(whole, 'ui');
  await Promise.all([store.save(), store.save()]);

  const expected = defaultConfig();
  expected.canary.keyword = 'acme';
  expected.screenshot.quality = 55;
  assert.equal(await readFile(file, 'utf8'), renderConfig(expected));
  assert.deepEqual(await readdir(path.dirname(file)), ['config.toml'], 'no temporary file is left');

  store.update({ chrome: { profile_dir: '/data/profile' } }, 'ui');
  await store.save();
  const reopened = await openConfigStore({ path: file, context: linux });
  assert.equal(reopened.get().chrome.profile_dir, '/data/profile');
  assert.deepEqual(reopened.get(), store.get());
});

test('a failed save reports the error, keeps the target and removes the temporary file', async (t) => {
  const file = await tempConfig(t);
  const store = await openConfigStore({ path: file, context: linux });
  await unlink(file);
  await mkdir(file); // a folder in the way makes the rename fail
  await assert.rejects(store.save());
  assert.deepEqual(await readdir(path.dirname(file)), ['config.toml']);
  await rmdir(file);
  await store.save(); // and the next save works
  assert.equal(await readFile(file, 'utf8'), renderConfig(defaultConfig()));
});
