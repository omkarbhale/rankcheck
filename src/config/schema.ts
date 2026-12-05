// One entry per key of docs/config.md: type, default, range or enum, description and `live` flag. The entries are
// plain data, so the Settings screen can be generated from them.
import type {
  AddedColumn,
  Config,
  LogLevel,
  MatchMode,
  ScreenshotFormat,
  ScreenshotPages,
} from '../contracts/index.ts';

export type FieldType =
  | 'string'
  | 'path'
  | 'boolean'
  | 'integer'
  | 'number'
  | 'enum'
  | 'enum-list'
  | 'string-list'
  | 'path-list'
  | 'string-table';

export interface Field<T = unknown> {
  type: FieldType;
  default: T;
  description: string;
  /** Can be changed during a run. */
  live: boolean;
  /** Inclusive range of an 'integer' or 'number'. */
  min?: number;
  max?: number;
  /** Allowed values of an 'enum', or allowed items of an 'enum-list'. */
  values?: readonly string[];
  /** Extra rule for a 'string'. */
  format?: 'non-empty' | 'hostname' | 'active-hours';
  /** For a 'path': what an empty value stands for. */
  emptyPath?: string;
}

export type Schema = { [S in keyof Config]: { [K in keyof Config[S]]: Field<Config[S][K]> } };

type Rules = Pick<Field, 'min' | 'max' | 'format' | 'emptyPath'>;

const field = <T>(type: FieldType, value: T, description: string, rules: Rules = {}): Field<T> => ({
  type,
  default: value,
  description,
  live: false,
  ...rules,
});
const text = (value: string, description: string, format?: Field['format']) =>
  field('string', value, description, format ? { format } : {});
const path = (value: string, description: string, emptyPath?: string) =>
  field('path', value, description, emptyPath ? { emptyPath } : {});
const bool = (value: boolean, description: string) => field('boolean', value, description);
const int = (value: number, min: number, description: string, max?: number) =>
  field('integer', value, description, max === undefined ? { min } : { min, max });
const num = (value: number, min: number, description: string) => field('number', value, description, { min });
const oneOf = <T extends string>(value: NoInfer<T>, values: readonly T[], description: string): Field<T> => ({
  ...field<T>('enum', value, description),
  values,
});
const live = <T extends Record<string, Field<any>>>(fields: T): T => {
  for (const entry of Object.values(fields)) entry.live = true;
  return fields;
};

const ADDED_COLUMNS: readonly AddedColumn[] = [
  'status',
  'page',
  'position',
  'result_url',
  'result_title',
  'checked_at',
  'screenshot',
  'rank_source',
  'notes',
];

export const SCHEMA: Schema = {
  google: {
    domain: text(
      'www.google.com',
      'Google host searched, e.g. "www.google.co.in". Ranks differ by Google domain, so use the one you check by hand.',
      'hostname',
    ),
    hl: text('en', 'Interface language (hl=). It affects page text and, slightly, results.'),
    gl: text('', 'Country (gl=). "" = do not send; Google then takes the location from the IP address.'),
    extra_params: field<Record<string, string>>(
      'string-table',
      {},
      'More query parameters for page 1, e.g. { pws = "0" }. Use sparingly: unusual parameters look unusual.',
    ),
  },
  input: {
    sheet: text('', 'Sheet to process. "" = choose in the UI (first sheet preselected).'),
    header_row: int(1, 1, 'Row holding the column headers. Data starts on the next row.'),
    keyword_column: text('', 'Keyword column: header text or column letter. "" = auto-detect.'),
    url_column: text('', 'URL column: header text or column letter. "" = auto-detect.'),
    ranking_column: text('', 'Ranking column: header text or column letter. "" = auto-detect.'),
    skip_rows_with_ranking: bool(false, 'Skip rows whose ranking cell is already filled in the input.'),
  },
  output: {
    dir: path(
      '%USERPROFILE%\\Documents\\rankcheck',
      'Folder where run folders are created.',
      '%USERPROFILE%\\Documents\\rankcheck',
    ),
    column_prefix: text('RC ', 'Prefix of the added column headers, so they are easy to tell apart and delete.'),
    added_columns: {
      ...field<AddedColumn[]>('enum-list', [...ADDED_COLUMNS], 'Which columns to add, and in what order.'),
      values: ADDED_COLUMNS,
    },
    not_found_value: text('>20', 'Written in the ranking column when the domain is not on page 1 or 2.'),
    failed_value: text('', 'Written for FAILED and SKIPPED rows. "" = leave the ranking cell untouched.'),
    save_every_rows: int(10, 1, 'Rewrite the filled workbook after this many finished rows...'),
    save_every_s: int(60, 10, '...or after this many seconds, whichever comes first.'),
  },
  match: {
    mode: oneOf<MatchMode>(
      'host',
      ['host', 'host-exact', 'extension-text'],
      "host = the shown host is the domain or a subdomain of it; host-exact = equal hosts only; extension-text = the extension's rule, the domain anywhere in the result's text.",
    ),
  },
  extension: {
    path: path(
      '',
      'Unpacked extension folder. "" = %LOCALAPPDATA%\\rankcheck\\extensions\\google-rank-checker.',
      '%LOCALAPPDATA%\\rankcheck\\extensions\\google-rank-checker',
    ),
    store_id: text(
      'ehgbmeaekkaeajmapeefcolejlaamdip',
      'Web Store ID, used to find the extension in your Chrome profiles and to download it.',
      'non-empty',
    ),
    required: bool(true, 'Refuse to run unless the extension is numbering results.'),
    seed_site_list: bool(true, "Write the row's domain into the extension's site list, so that it draws numbers."),
    wait_ms: int(3000, 0, "Milliseconds to wait for the extension's numbers after the page settles."),
    extra_paths: field<string[]>('path-list', [], 'Further unpacked extensions to load.'),
  },
  serp: {
    result_selector: text(
      'div[jscontroller="SC7lYd"]',
      'CSS selector of a numbered result. Mirrors the extension.',
      'non-empty',
    ),
    start_param: text('start', 'URL offset parameter used for numbering.', 'non-empty'),
    next_link_selector: text('#pnnext', "CSS selector of Google's Next link, used to reach page 2.", 'non-empty'),
    settle_ms: int(4000, 0, 'Maximum milliseconds to wait for network quiet after load.'),
    nav_timeout_ms: int(30000, 1, 'Navigation timeout in milliseconds.'),
    layout_guard_min_titles: int(
      3,
      1,
      'This many result titles with none matching result_selector means the layout changed: the run pauses.',
    ),
  },
  chrome: {
    path: path('', 'Chrome executable. "" = auto-detect the installed Chrome.'),
    profile_dir: path(
      '',
      'Dedicated worker profile. "" = %LOCALAPPDATA%\\rankcheck\\worker-profile. Never your own Chrome profile.',
      '%LOCALAPPDATA%\\rankcheck\\worker-profile',
    ),
    headless: bool(true, 'false shows the worker window, for debugging only.'),
    window_width: int(1366, 1, 'Viewport width of the worker tabs, which is also the screenshot width.'),
    window_height: int(900, 1, 'Viewport height of the worker tabs.'),
    fix_user_agent: bool(true, 'Say Chrome instead of HeadlessChrome, and hide the automation switches.'),
    disable_preloading: bool(true, 'Turn "Preload pages" off, so Chrome never prefetches results.'),
    extra_args: field<string[]>('string-list', [], 'Extra Chrome switches, for troubleshooting.'),
  },
  pacing: live({
    min_gap_s: num(12, 0, 'Shortest gap in seconds between results-page loads, shared by all tabs.'),
    max_gap_s: num(30, 0, 'Longest gap in seconds between results-page loads.'),
    page2_min_gap_s: num(4, 0, 'Shortest gap in seconds between page 1 and page 2 of a keyword.'),
    page2_max_gap_s: num(10, 0, 'Longest gap in seconds between page 1 and page 2 of a keyword.'),
    break_every_min: int(40, 1, 'A break is taken after at least this many page loads...'),
    break_every_max: int(80, 1, '...and at most this many.'),
    break_min_s: num(120, 0, 'Shortest break in seconds.'),
    break_max_s: num(360, 0, 'Longest break in seconds.'),
    max_searches_per_session: int(0, 0, 'Stop the session after this many page loads. 0 = no cap.'),
    active_hours: text(
      '',
      'Run only inside this local time window, e.g. "08:30-18:30". "" = any time.',
      'active-hours',
    ),
  }),
  concurrency: live({
    tabs: int(1, 1, 'Results pages handled in parallel, under the shared gap.', 4),
  }),
  captcha: live({
    solve_timeout_s: int(900, 1, 'Seconds after which an unsolved captcha notifies again; the run stays paused.'),
    cooldown_min_s: num(60, 0, 'Shortest pause in seconds after a solved captcha.'),
    cooldown_max_s: num(180, 0, 'Longest pause in seconds after a solved captcha.'),
    backoff_factor: num(1.5, 1, 'All gaps are multiplied by this after a captcha...'),
    backoff_searches: int(30, 0, '...for this many following page loads.'),
    storm_count: int(2, 1, 'A storm is this many captchas...'),
    storm_within_searches: int(15, 1, '...within this many page loads...'),
    storm_per_hour: int(3, 1, '...or this many captchas within 60 minutes. A storm stops the run.'),
    storm_cooldown_min: int(60, 0, 'Minutes after a storm during which resuming is refused.'),
    hard_block_cooldown_min: int(360, 0, 'Minutes after a hard block during which resuming is refused.'),
  }),
  canary: {
    keyword: text('', 'A search where the domain should always rank near the top, usually the brand. "" = off.'),
    domain: text('', 'Domain expected for the canary. "" = the sheet\'s most common domain.'),
    max_rank: int(3, 1, 'The canary passes if the domain is at this rank or better.'),
    every_rows: int(100, 1, 'Run the canary at session start and every this many rows.'),
    misses_to_stop: int(2, 1, 'This many consecutive canary misses stop the run.'),
    found_rate_watch: bool(true, 'Warn when the recent found rate is under half that of the previous run.'),
  },
  screenshot: {
    pages: oneOf<ScreenshotPages>(
      'decisive',
      ['decisive', 'all', 'none'],
      'decisive = the page where found, or both when not found; all = every loaded page; none = no screenshots.',
    ),
    format: oneOf<ScreenshotFormat>('jpeg', ['jpeg', 'png'], 'PNG is about 3 to 5 times larger.'),
    quality: int(70, 1, 'JPEG quality.', 100),
    full_page: bool(true, 'Capture the whole page, not just the viewport.'),
    highlight: bool(true, 'Outline the matched result.'),
    banner: bool(true, 'Pin a proof strip to the top of the image.'),
  },
  retry: {
    max_attempts: int(2, 1, 'Maximum attempts for a row before it stays FAILED.'),
    auto_retry_at_end: bool(true, 'Retry FAILED rows once more after the queue is empty, if attempts remain.'),
  },
  ui: {
    port: int(0, 0, 'Local port on 127.0.0.1. 0 = pick a free one.', 65535),
    open_window: bool(true, 'Open the app window on start.'),
    sound: bool(true, 'Play a sound when attention is needed.'),
    desktop_notifications: bool(true, 'Show a Windows notification when attention is needed.'),
  },
  log: {
    level: oneOf<LogLevel>('info', ['debug', 'info', 'warn'], 'Log detail in rankcheck.log and the console.'),
  },
};

/** Pairs where the first key must not exceed the second. */
export const ORDERED_PAIRS: readonly (readonly [string, string])[] = [
  ['pacing.min_gap_s', 'pacing.max_gap_s'],
  ['pacing.page2_min_gap_s', 'pacing.page2_max_gap_s'],
  ['pacing.break_every_min', 'pacing.break_every_max'],
  ['pacing.break_min_s', 'pacing.break_max_s'],
  ['captcha.cooldown_min_s', 'captcha.cooldown_max_s'],
];

/** Every key as `[section, key, dotted name, entry]`, in file order. */
export const FIELDS: readonly (readonly [string, string, string, Field])[] = Object.entries(SCHEMA).flatMap(
  ([section, fields]) =>
    Object.entries(fields as Record<string, Field>).map(
      ([key, entry]) => [section, key, `${section}.${key}`, entry] as const,
    ),
);

/** The default settings, as written to a new file: `%VAR%` references and empty paths are not expanded. */
export const defaultConfig = (): Config => {
  const config: Record<string, Record<string, unknown>> = {};
  for (const [section, key, , entry] of FIELDS) (config[section] ??= {})[key] = structuredClone(entry.default);
  return config as unknown as Config;
};
