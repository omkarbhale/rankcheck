// Shared by the tests of this folder only.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Config, SearchTab } from '../contracts/index.ts';

export const testChrome = process.env.RANKCHECK_TEST_CHROME ?? '';
export const skipWithoutChrome = testChrome ? false : 'set RANKCHECK_TEST_CHROME to a Chrome or Chromium executable';

export const testExtension = fileURLToPath(new URL('./testdata/test-extension', import.meta.url));

export async function tempDir(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), 'rankcheck-test-'));
}

export async function removeTempDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); // Windows releases files late
}

/** The defaults of docs/config.md, pointed into a temporary folder and cut off from the network. */
export function testConfig(dir: string, extensionPath = testExtension): Config {
  return {
    google: { domain: 'www.google.com', hl: 'en', gl: '', extra_params: {} },
    input: {
      sheet: '',
      header_row: 1,
      keyword_column: '',
      url_column: '',
      ranking_column: '',
      skip_rows_with_ranking: false,
    },
    output: {
      dir: path.join(dir, 'output'),
      column_prefix: 'RC ',
      added_columns: ['status'],
      not_found_value: '>20',
      failed_value: '',
      save_every_rows: 10,
      save_every_s: 60,
    },
    match: { mode: 'host' },
    extension: {
      path: extensionPath,
      store_id: 'ehgbmeaekkaeajmapeefcolejlaamdip',
      required: true,
      seed_site_list: true,
      wait_ms: 3000,
      extra_paths: [],
    },
    serp: {
      result_selector: 'div[jscontroller="SC7lYd"]',
      start_param: 'start',
      next_link_selector: '#pnnext',
      settle_ms: 4000,
      nav_timeout_ms: 30000,
      layout_guard_min_titles: 3,
    },
    chrome: {
      path: testChrome,
      profile_dir: path.join(dir, 'profile'),
      headless: true,
      window_width: 1366,
      window_height: 900,
      fix_user_agent: true,
      disable_preloading: true,
      // No test may reach the internet: every name that is not answered by interception fails to resolve.
      extra_args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
    },
    pacing: {
      min_gap_s: 12,
      max_gap_s: 30,
      page2_min_gap_s: 4,
      page2_max_gap_s: 10,
      break_every_min: 40,
      break_every_max: 80,
      break_min_s: 120,
      break_max_s: 360,
      max_searches_per_session: 0,
      active_hours: '',
    },
    concurrency: { tabs: 1 },
    captcha: {
      solve_timeout_s: 900,
      cooldown_min_s: 60,
      cooldown_max_s: 180,
      backoff_factor: 1.5,
      backoff_searches: 30,
      storm_count: 2,
      storm_within_searches: 15,
      storm_per_hour: 3,
      storm_cooldown_min: 60,
      hard_block_cooldown_min: 360,
    },
    canary: { keyword: '', domain: '', max_rank: 3, every_rows: 100, misses_to_stop: 2, found_rate_watch: true },
    screenshot: { pages: 'decisive', format: 'jpeg', quality: 70, full_page: true, highlight: true, banner: true },
    retry: { max_attempts: 2, auto_retry_at_end: true },
    ui: { port: 0, open_window: false, sound: false, desktop_notifications: false },
    log: { level: 'info' },
  };
}

/** Runs an expression in the tab and returns its (awaited) value. */
export async function evaluate<T>(tab: SearchTab, expression: string): Promise<T> {
  const reply = await tab.cdp().send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? 'evaluation failed');
  return reply.result.value as T;
}
