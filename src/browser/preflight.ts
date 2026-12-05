// The setup check. It starts the worker browser, tries everything a run depends on without contacting Google,
// and reports one line per check with what to do about a failure.
import { mkdir, mkdtemp, rm, stat, statfs, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserSession, Config, LaunchResult, Preflight, PreflightCheck, SearchTab } from '../contracts/index.ts';
import { chromeNotFoundMessage, discoverChrome } from './discover.ts';
import { FIXTURE_RESULT_SELECTOR, PREFLIGHT_HTML, servePage } from './offline-page.ts';
import { NO_PRELOADING, readPreloadingPref } from './prefs.ts';
import { createBrowserSession } from './session.ts';

export const MIN_FREE_BYTES = 1024 ** 3;

const FIX = {
  chrome: 'Install Google Chrome, or set chrome.path to chrome.exe.',
  pipe:
    'Close other rankcheck windows and try again. On a work PC, check chrome://policy for RemoteDebuggingAllowed ' +
    'or DeveloperToolsAvailability, or set chrome.path to a Chrome for Testing chrome.exe.',
  load:
    'Copy the extension again from the setup screen. On a work PC, check chrome://policy for ' +
    'ExtensionInstallBlocklist or DeveloperToolsAvailability.',
  numbering:
    'Copy the newest extension from your own Chrome, keep extension.seed_site_list on, and check that ' +
    'google.domain is a Google address. If it still draws no numbers, the extension needs an update.',
  screenshot: 'Check the screenshot settings (format and quality) and that the temporary folder is writable.',
  preloading: 'Close every Chrome that uses the worker profile, or reset the search profile, then check again.',
  output: 'Choose a folder you can write to in output.dir.',
  disk: 'Free at least 1 GB on the drive that holds output.dir, or point output.dir at another drive.',
} as const;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const pass = (id: string, detail: string): PreflightCheck => ({ id, ok: true, detail });
const fail = (id: string, detail: string, fix: string): PreflightCheck => ({ id, ok: false, detail, fix });

/** With `extension.required = false` a run can go on without the extension, so its absence is not a failure. */
function extensionProblem(cfg: Config, detail: string, fix: string): PreflightCheck {
  return cfg.extension.required
    ? fail('extension', detail, fix)
    : { id: 'extension', ok: true, detail: `${detail}; rankcheck will draw its own numbers`, fix };
}

/** Loads the built-in results page at a Google URL and counts the items the extension numbered. */
async function checkNumbering(
  session: BrowserSession,
  tab: SearchTab,
  cfg: Config,
  launched: LaunchResult,
): Promise<PreflightCheck> {
  const { extension } = launched;
  if (!extension.loaded) return extensionProblem(cfg, `not loaded: ${extension.error}`, FIX.load);
  try {
    await session.setSiteList(['example.com']);
    const url = `https://${cfg.google.domain}/search?q=rankcheck-preflight`;
    const stop = await servePage(tab, url, PREFLIGHT_HTML);
    try {
      const nav = await tab.navigate(url);
      if (nav.error) throw new Error(nav.error);
      await tab.settle({ ...cfg, serp: { ...cfg.serp, result_selector: FIXTURE_RESULT_SELECTOR } });
      const counts = (await tab.cdp().send('Runtime.evaluate', {
        returnByValue: true,
        expression: `[document.querySelectorAll('${FIXTURE_RESULT_SELECTOR}').length,
          document.querySelectorAll('${FIXTURE_RESULT_SELECTOR}.serp-rank[data-rank]').length]`,
      })) as { result: { value: [number, number] } };
      const [items, numbered] = counts.result.value;
      if (items === 0 || numbered !== items) {
        return extensionProblem(cfg, `loaded, but numbered ${numbered} of ${items} test results`, FIX.numbering);
      }
      return pass('extension', `version ${extension.version} numbered ${numbered} of ${items} test results`);
    } finally {
      await stop();
    }
  } catch (error) {
    return extensionProblem(cfg, `could not be tested: ${messageOf(error)}`, FIX.numbering);
  }
}

async function checkScreenshot(tab: SearchTab, cfg: Config): Promise<PreflightCheck> {
  let dir: string | null = null;
  try {
    dir = await mkdtemp(path.join(tmpdir(), 'rankcheck-preflight-'));
    const file = path.join(dir, `test.${cfg.screenshot.format === 'png' ? 'png' : 'jpg'}`);
    await tab.screenshot(file, cfg.screenshot);
    const { size } = await stat(file);
    return size > 0 ? pass('screenshot', `${size} bytes`) : fail('screenshot', 'the image is empty', FIX.screenshot);
  } catch (error) {
    return fail('screenshot', messageOf(error), FIX.screenshot);
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true });
  }
}

/** Launches the worker browser once and returns the checks that need it, in display order. */
async function browserChecks(cfg: Config): Promise<PreflightCheck[]> {
  const notChecked = (id: string, why: string, fix: string) => fail(id, `not checked: ${why}`, fix);
  const found = await discoverChrome(cfg.chrome.path);
  if (!found) {
    return [
      fail('chrome', chromeNotFoundMessage(cfg.chrome.path), FIX.chrome),
      notChecked('pipe', 'Chrome was not found', FIX.chrome),
      notChecked('extension', 'Chrome was not found', FIX.chrome),
      notChecked('screenshot', 'Chrome was not found', FIX.chrome),
    ];
  }

  const session = createBrowserSession({ analyseSource: '', decorateSource: '' }); // neither is used here
  try {
    let launched: LaunchResult;
    try {
      launched = await session.launch(cfg);
    } catch (error) {
      return [
        pass('chrome', found.path),
        fail('pipe', messageOf(error), FIX.pipe),
        notChecked('extension', 'Chrome did not start', FIX.pipe),
        notChecked('screenshot', 'Chrome did not start', FIX.pipe),
      ];
    }
    const checks = [
      pass('chrome', `${launched.chromePath} (version ${launched.chromeVersion})`),
      pass('pipe', 'connected over a pipe'),
    ];
    try {
      const tab = await session.openTab();
      checks.push(await checkNumbering(session, tab, cfg, launched));
      checks.push(await checkScreenshot(tab, cfg));
    } catch (error) {
      const why = `no tab could be opened: ${messageOf(error)}`;
      checks.push(notChecked('extension', why, FIX.pipe), notChecked('screenshot', why, FIX.pipe));
    }
    return checks;
  } finally {
    await session.close(); // Chrome writes its preferences on the way out
  }
}

async function checkPreloading(cfg: Config): Promise<PreflightCheck> {
  if (!cfg.chrome.disable_preloading) return pass('preloading', 'left as it is: chrome.disable_preloading is off');
  try {
    const value = await readPreloadingPref(cfg.chrome.profile_dir);
    return value === NO_PRELOADING
      ? pass('preloading', 'preloading is off in the worker profile')
      : fail('preloading', `net.network_prediction_options is ${value ?? 'unset'}`, FIX.preloading);
  } catch (error) {
    return fail('preloading', messageOf(error), FIX.preloading);
  }
}

async function checkOutput(dir: string): Promise<PreflightCheck> {
  try {
    await mkdir(dir, { recursive: true });
    const probe = path.join(dir, `.rankcheck-write-test-${process.pid}-${Date.now()}`);
    await writeFile(probe, '', { flag: 'wx' });
    await unlink(probe);
    return pass('output', dir);
  } catch (error) {
    return fail('output', messageOf(error), FIX.output);
  }
}

/** Free space on the drive of `dir`, measured at its nearest existing parent. */
export async function freeBytes(dir: string): Promise<number> {
  let current = path.resolve(dir);
  for (;;) {
    try {
      const { bavail, bsize } = await statfs(current);
      return bavail * bsize;
    } catch (error) {
      const parent = path.dirname(current);
      if (parent === current) throw error;
      current = parent;
    }
  }
}

async function checkDisk(dir: string): Promise<PreflightCheck> {
  try {
    const free = await freeBytes(dir);
    const detail = `${(free / MIN_FREE_BYTES).toFixed(1)} GB free`;
    return free >= MIN_FREE_BYTES ? pass('disk', detail) : fail('disk', detail, FIX.disk);
  } catch (error) {
    return fail('disk', messageOf(error), FIX.disk);
  }
}

/** Do not call while a run holds the worker profile: Chrome allows one instance per profile. */
export const preflight: Preflight = async (cfg) => [
  ...(await browserChecks(cfg)),
  await checkPreloading(cfg),
  await checkOutput(cfg.output.dir),
  await checkDisk(cfg.output.dir),
];
