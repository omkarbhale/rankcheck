// packaging/build.mjs, with a stand-in node.exe so nothing is downloaded.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import pkg from '../../package.json' with { type: 'json' };
import { readZip } from '../../src/browser/zip.ts';

const run = promisify(execFile);
const root = fileURLToPath(new URL('../..', import.meta.url));
const build = path.join(root, 'packaging', 'build.mjs');
const zipName = `rankcheck-${pkg.version}-win-x64.zip`;

/** A temporary folder with a space in its name, holding a stand-in node.exe. */
async function workspace(t: test.TestContext, nodeExe: Uint8Array = Buffer.from('stand-in for node.exe')) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rankcheck build '));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const node = path.join(dir, 'node.exe');
  await writeFile(node, nodeExe);
  return { dir, node, out: path.join(dir, 'out') };
}

/** Builds, and returns the archive's files by name. */
async function buildZip(node: string, out: string, ...extra: string[]) {
  await run(process.execPath, [build, '--node', node, '--out', out, ...extra]);
  const entries = readZip(await readFile(path.join(out, zipName)));
  return new Map(entries.map(({ name, data }) => [name, data]));
}

async function extract(files: Map<string, Buffer>, dir: string) {
  for (const [name, data] of files) {
    const target = path.join(dir, ...name.split('/'));
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, data);
  }
}

/** Runs the extracted application where no node_modules folder can help it. */
async function runApp(dir: string, ...args: string[]) {
  const app = path.join(dir, 'rankcheck', 'app', 'rankcheck.mjs');
  const { stdout } = await run(process.execPath, [app, ...args], { cwd: dir });
  return stdout.trim();
}

async function uiFiles() {
  const ui = path.join(root, 'ui');
  if (!existsSync(ui)) return [];
  const found = await readdir(ui, { recursive: true, withFileTypes: true });
  return found
    .filter((item) => item.isFile() && !item.name.includes('.test.') && !item.name.endsWith('.md'))
    .map((item) => path.relative(ui, path.join(item.parentPath, item.name)).split(path.sep).join('/'));
}

test('the zip has the layout in the design, and the app in it runs by itself', async (t) => {
  const { dir, node, out } = await workspace(t);
  const files = await buildZip(node, out);

  const expected = [
    'rankcheck/Start rankcheck.cmd',
    'rankcheck/README.txt',
    'rankcheck/runtime/node.exe',
    'rankcheck/app/rankcheck.mjs',
    ...(await uiFiles()).map((file) => `rankcheck/app/ui/${file}`),
  ];
  assert.deepEqual([...files.keys()].sort(), expected.sort());
  assert.equal(files.get('rankcheck/runtime/node.exe')?.toString(), 'stand-in for node.exe');

  await extract(files, dir);
  assert.equal(await runApp(dir, '--version'), `rankcheck ${pkg.version}`);
});

test('the bundled app starts, serves the UI beside it and quits when asked', async (t) => {
  const { dir, node, out } = await workspace(t);
  await extract(await buildZip(node, out), dir);
  const localAppData = path.join(dir, 'local app data');
  const data = path.join(localAppData, 'rankcheck');
  await mkdir(data, { recursive: true });
  await writeFile(path.join(data, 'config.toml'), '[ui]\nopen_window = false\n');

  const app = spawn(process.execPath, [path.join(dir, 'rankcheck', 'app', 'rankcheck.mjs')], {
    cwd: dir,
    env: { ...process.env, LOCALAPPDATA: localAppData },
  });
  t.after(() => void app.kill('SIGKILL'));
  let output = '';
  app.stdout.on('data', (chunk) => (output += chunk));
  app.stderr.on('data', (chunk) => (output += chunk));
  const exited = new Promise((resolve) => app.once('exit', resolve));
  let address: RegExpExecArray | null = null;
  for (let i = 0; i < 300 && !address; i++) {
    await delay(100);
    address = /(http:\/\/127\.0\.0\.1:\d+)\/#([\w-]+)/.exec(output);
  }
  assert.ok(address, output);
  const [, origin, token] = address;
  const page = await (await fetch(`${origin}/`)).text();
  assert.match(page, /<title>rankcheck<\/title>/);
  await fetch(`${origin}/api/quit`, { method: 'POST', headers: { 'x-rankcheck-token': token! } });
  assert.equal(await exited, 0, output);
});

test('the launcher and the README are Windows text, and the launcher starts the bundled node minimised', async (t) => {
  const { node, out } = await workspace(t);
  const files = await buildZip(node, out);

  for (const name of ['rankcheck/Start rankcheck.cmd', 'rankcheck/README.txt']) {
    const text = files.get(name)?.toString('utf8') ?? '';
    assert.match(text, /\r\n/, name);
    assert.doesNotMatch(text, /(?<!\r)\n/, `${name} has a bare line feed`);
  }
  assert.deepEqual(files.get('rankcheck/Start rankcheck.cmd')?.toString('utf8').split('\r\n'), [
    '@echo off',
    'start "rankcheck" /min "%~dp0runtime\\node.exe" "%~dp0app\\rankcheck.mjs"',
    '',
  ]);
});

test('the dependencies and the page scripts work from the bundle', async (t) => {
  const { dir, node, out } = await workspace(t);
  const probe = fileURLToPath(new URL('./bundle-probe.ts', import.meta.url));
  await extract(await buildZip(node, out, '--entry', probe), dir);

  assert.deepEqual(JSON.parse(await runApp(dir)), {
    rowCount: { Sheet1: 1 },
    googleDomain: 'www.google.com',
    launch: 'function',
    pageScripts: ['function', 'function'],
    helpers: false,
  });
});

test('a zip over 45 MB is refused and not written', async (t) => {
  const { node, out } = await workspace(t, randomBytes(45_000_000));
  await assert.rejects(buildZip(node, out), /over the limit of 45000000/);
  assert.equal(existsSync(path.join(out, zipName)), false);
});
