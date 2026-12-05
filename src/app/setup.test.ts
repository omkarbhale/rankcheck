import assert from 'node:assert/strict';
import { access, cp, mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test, { describe, type TestContext } from 'node:test';
import type { Browser } from 'puppeteer-core';
import { attachFakeGoogle, testChromeSkip } from '../../test/fake-google/index.ts';
import { createBrowserSession } from '../browser/index.ts';
import { removeTempDir, tempDir, testConfig, testExtension } from '../browser/testing.ts';
import type { BrowserSession, Config, ConfigStore, HandoffChannel, HandoffServerMsg } from '../contracts/index.ts';
import { createHandoffBridge } from '../handoff/bridge.ts';
import { createPolicy } from '../policy/index.ts';
import { SERP_ANALYSE_SOURCE } from '../serp/analyse.page.ts';
import { SERP_DECORATE_SOURCE } from '../serp/decorate.page.ts';
import { createSetup, type SetupOptions } from './setup.ts';

const storeOf = (cfg: Config): ConfigStore => ({
  get: () => cfg,
  update: () => cfg,
  save: async () => {},
  onChange: () => () => {},
});

const exists = (file: string): Promise<boolean> =>
  access(file).then(
    () => true,
    () => false,
  );

/** rankcheck's extension folder is `own`, and the person's Chrome has the extension in one profile. */
async function setup(t: TestContext, options: Partial<SetupOptions> = {}) {
  const dir = await tempDir();
  t.after(() => removeTempDir(dir));
  const own = path.join(dir, 'own');
  const chrome = path.join(dir, 'user-data');
  const cfg = testConfig(dir, own);
  const installed = path.join(chrome, 'Default', 'Extensions', cfg.extension.store_id, '1.0.0_0');
  await cp(testExtension, installed, { recursive: true });
  const actions = createSetup({
    config: storeOf(cfg),
    policy: createPolicy({ config: cfg }),
    bridge: createHandoffBridge(),
    createSession: () => assert.fail('no browser is needed here'),
    extensionDir: own,
    chromeUserData: chrome,
    ...options,
  });
  return { dir, own, chrome, cfg, actions };
}

test('the extension is copied from the person’s Chrome into rankcheck’s folder', async (t) => {
  const { own, actions } = await setup(t);
  assert.deepEqual((await actions.info()).extension, {
    folder: own,
    custom: false,
    version: null,
    inChrome: '1.0.0',
  });
  const copied = await actions.copyExtension();
  assert.equal(copied.ok, true, copied.message);
  assert.equal((await actions.info()).extension.version, '1.0.0');
  assert.equal(await actions.copyIfMissing(), null, 'it is there now');
});

test('first-time setup copies it without being asked', async (t) => {
  const { own, actions } = await setup(t);
  assert.equal((await actions.copyIfMissing())!.ok, true);
  assert.ok(await exists(path.join(own, 'manifest.json')));
});

test('a chosen folder is copied, even as Explorer quotes it; a folder of the person’s own is never written', async (t) => {
  const { dir, cfg, actions } = await setup(t, { chromeUserData: null });
  assert.equal((await actions.copyExtension()).ok, false, 'no Chrome to copy from');
  assert.equal((await actions.useExtensionFolder(`"${testExtension}"`)).ok, true);
  await assert.rejects(actions.useExtensionFolder(dir), /not an unpacked extension/);

  cfg.extension.path = path.join(dir, 'theirs');
  assert.equal((await actions.info()).extension.custom, true);
  for (const result of [await actions.copyExtension(), await actions.useExtensionFolder(testExtension)]) {
    assert.equal(result.ok, false);
    assert.match(result.message, /extension\.path/);
  }
  assert.equal(await exists(cfg.extension.path), false);
});

test('resetting the profile sets it aside, and refuses what is not rankcheck’s profile', async (t) => {
  const { dir, chrome, cfg, actions } = await setup(t);
  const profile = cfg.chrome.profile_dir;
  assert.equal((await actions.resetProfile()).ok, true, 'nothing there yet');

  await mkdir(profile);
  await writeFile(path.join(profile, 'holiday.jpg'), 'x');
  assert.match((await actions.resetProfile()).message, /does not look like a Chrome profile/);

  await writeFile(path.join(profile, 'Local State'), '{}');
  const reset = await actions.resetProfile();
  assert.equal(reset.ok, true, reset.message);
  assert.equal(await exists(profile), false);
  const aside = (await readdir(dir)).find((name) => name.startsWith('profile.old-'))!;
  assert.ok(await exists(path.join(dir, aside, 'holiday.jpg')), 'nothing was deleted');

  cfg.chrome.profile_dir = path.join(chrome, 'Default');
  assert.match((await actions.resetProfile()).message, /your own Chrome/);
  assert.ok(await exists(cfg.chrome.profile_dir));
});

describe('Google’s consent page', { skip: testChromeSkip(), timeout: 120_000 }, () => {
  async function consent(t: TestContext, keyword: string) {
    let browser: Browser | null = null;
    const createSession = (): BrowserSession =>
      createBrowserSession({
        analyseSource: SERP_ANALYSE_SOURCE,
        decorateSource: SERP_DECORATE_SOURCE,
        showWindow: false,
        async onBrowserLaunched(launched) {
          browser = launched;
          await attachFakeGoogle(launched);
        },
      });
    const { cfg, actions } = await setup(t, { createSession, pollMs: 50 });
    cfg.extension.path = testExtension;
    cfg.canary.keyword = keyword;
    const messages: HandoffServerMsg[] = [];
    const channel: HandoffChannel = { send: (msg) => messages.push(msg), onMessage: () => () => {} };
    const ended = () => messages.flatMap((msg) => (msg.type === 'ended' ? [msg.outcome] : []));
    return { actions, channel, messages, ended, browser: () => browser! };
  }

  test('is shown until the person has answered it', async (t) => {
    const h = await consent(t, 'consent');
    let asked = 0;
    const result = await h.actions.consent(h.channel, new AbortController().signal, () => {
      asked++;
      void (async () => {
        const page = (await h.browser().pages()).find((p) => p.url().includes('consent.google.com'))!;
        await page.click('#accept');
      })();
    });
    assert.deepEqual(result, { ok: true, message: 'Answered. The search profile remembers it.' });
    assert.equal(asked, 1);
    assert.deepEqual(h.ended(), ['resolved']);
    assert.equal(h.browser().connected, false, 'the browser is closed again');
  });

  test('can be cancelled', async (t) => {
    const h = await consent(t, 'consent');
    const abort = new AbortController();
    const result = await h.actions.consent(h.channel, abort.signal, () => setTimeout(() => abort.abort(), 300));
    assert.deepEqual(result, { ok: false, message: 'Cancelled.' });
    assert.deepEqual(h.ended(), ['stopped']);
    assert.ok(
      h.messages.some((msg) => msg.type === 'frame'),
      'the page was streamed',
    );
    assert.equal(h.browser().connected, false);
  });

  test('says so when Google shows none', async (t) => {
    const h = await consent(t, 'found-p1');
    const result = await h.actions.consent(h.channel, new AbortController().signal, () => assert.fail('not asked'));
    assert.equal(result.ok, true);
    assert.match(result.message, /no consent page/);
    assert.deepEqual(h.messages, []);
  });
});
