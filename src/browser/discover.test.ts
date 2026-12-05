import assert from 'node:assert/strict';
import test from 'node:test';
import { discoverChrome, parseRegQuery, REGISTRY_KEYS, type DiscoverHost } from './discover.ts';

const CHROME = 'Google\\Chrome\\Application\\chrome.exe';
const ENV = {
  ProgramFiles: 'C:\\Program Files',
  'ProgramFiles(x86)': 'C:\\Program Files (x86)',
  LOCALAPPDATA: 'C:\\Users\\a b\\AppData\\Local',
};

function windows(files: string[], registry: Record<string, string> = {}): DiscoverHost {
  return {
    platform: 'win32',
    env: ENV,
    isFile: (file) => files.includes(file),
    readRegistryDefault: async (key) => registry[key] ?? null,
  };
}

test('searches the Windows locations in the order of the design', async () => {
  const system = `${ENV.ProgramFiles}\\${CHROME}`;
  const x86 = `${ENV['ProgramFiles(x86)']}\\${CHROME}`;
  const user = `${ENV.LOCALAPPDATA}\\${CHROME}`;
  const [hkcu, hklm] = REGISTRY_KEYS;
  const registry = { [hkcu]: 'D:\\hkcu\\chrome.exe', [hklm]: 'D:\\hklm\\chrome.exe' };
  const all = ['E:\\own.exe', system, x86, user, 'D:\\hkcu\\chrome.exe', 'D:\\hklm\\chrome.exe'];

  const configured = await discoverChrome('E:\\own.exe', windows(all, registry));
  assert.deepEqual(configured, { path: 'E:\\own.exe', source: 'config' });
  const order = [system, x86, user, 'D:\\hkcu\\chrome.exe', 'D:\\hklm\\chrome.exe'];
  for (const [i, expected] of order.entries()) {
    const found = await discoverChrome('', windows(order.slice(i), registry));
    assert.equal(found?.path, expected);
    assert.equal(found?.source, i < 3 ? 'install-dir' : 'registry');
  }
  assert.equal(await discoverChrome('', windows([], registry)), null);
});

test('does not fall back to another Chrome when chrome.path is wrong', async () => {
  assert.equal(await discoverChrome('E:\\gone.exe', windows([`${ENV.ProgramFiles}\\${CHROME}`])), null);
});

test('reads the path out of reg query output', () => {
  const output = [
    '',
    'HKEY_LOCAL_MACHINE\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe',
    '    (Standard)    REG_SZ    C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    '',
  ].join('\r\n');
  assert.equal(parseRegQuery(output), 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe');
  assert.equal(parseRegQuery('    (Default)    REG_EXPAND_SZ    "C:\\x y\\chrome.exe"'), 'C:\\x y\\chrome.exe');
  assert.equal(parseRegQuery('ERROR: The system was unable to find the specified registry key or value.'), null);
});
