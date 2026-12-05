// Mirrors docs/config.md one-to-one: one interface per TOML section, same key names and types.

export type MatchMode = 'host' | 'host-exact' | 'extension-text';
export type AddedColumn =
  | 'status'
  | 'page'
  | 'position'
  | 'result_url'
  | 'result_title'
  | 'checked_at'
  | 'screenshot'
  | 'rank_source'
  | 'notes';
export type ScreenshotPages = 'decisive' | 'all' | 'none';
export type ScreenshotFormat = 'jpeg' | 'png';
export type LogLevel = 'debug' | 'info' | 'warn';

export interface GoogleConfig {
  domain: string;
  hl: string;
  gl: string;
  extra_params: Record<string, string>;
}

export interface InputConfig {
  sheet: string;
  header_row: number;
  keyword_column: string;
  url_column: string;
  ranking_column: string;
  skip_rows_with_ranking: boolean;
}

export interface OutputConfig {
  dir: string;
  column_prefix: string;
  added_columns: AddedColumn[];
  not_found_value: string;
  failed_value: string;
  save_every_rows: number;
  save_every_s: number;
}

export interface MatchConfig {
  mode: MatchMode;
}

export interface ExtensionConfig {
  path: string;
  store_id: string;
  required: boolean;
  seed_site_list: boolean;
  wait_ms: number;
  extra_paths: string[];
}

export interface SerpConfig {
  result_selector: string;
  start_param: string;
  next_link_selector: string;
  settle_ms: number;
  nav_timeout_ms: number;
  layout_guard_min_titles: number;
}

export interface ChromeConfig {
  path: string;
  profile_dir: string;
  headless: boolean;
  window_width: number;
  window_height: number;
  fix_user_agent: boolean;
  disable_preloading: boolean;
  extra_args: string[];
}

export interface PacingConfig {
  min_gap_s: number;
  max_gap_s: number;
  page2_min_gap_s: number;
  page2_max_gap_s: number;
  break_every_min: number;
  break_every_max: number;
  break_min_s: number;
  break_max_s: number;
  max_searches_per_session: number;
  active_hours: string;
}

export interface ConcurrencyConfig {
  tabs: number;
}

export interface CaptchaConfig {
  solve_timeout_s: number;
  cooldown_min_s: number;
  cooldown_max_s: number;
  backoff_factor: number;
  backoff_searches: number;
  storm_count: number;
  storm_within_searches: number;
  storm_per_hour: number;
  storm_cooldown_min: number;
  hard_block_cooldown_min: number;
}

export interface CanaryConfig {
  keyword: string;
  domain: string;
  max_rank: number;
  every_rows: number;
  misses_to_stop: number;
  found_rate_watch: boolean;
}

export interface ScreenshotConfig {
  pages: ScreenshotPages;
  format: ScreenshotFormat;
  quality: number;
  full_page: boolean;
  highlight: boolean;
  banner: boolean;
}

export interface RetryConfig {
  max_attempts: number;
  auto_retry_at_end: boolean;
}

export interface UiConfig {
  port: number;
  open_window: boolean;
  sound: boolean;
  desktop_notifications: boolean;
}

export interface LogConfig {
  level: LogLevel;
}

export interface Config {
  google: GoogleConfig;
  input: InputConfig;
  output: OutputConfig;
  match: MatchConfig;
  extension: ExtensionConfig;
  serp: SerpConfig;
  chrome: ChromeConfig;
  pacing: PacingConfig;
  concurrency: ConcurrencyConfig;
  captcha: CaptchaConfig;
  canary: CanaryConfig;
  screenshot: ScreenshotConfig;
  retry: RetryConfig;
  ui: UiConfig;
  log: LogConfig;
}

/** Every property optional, recursively. Arrays are replaced whole, never merged element by element. */
export type DeepPartial<T> = T extends readonly unknown[]
  ? T
  : T extends object
    ? { [K in keyof T]?: DeepPartial<T[K]> }
    : T;

export interface ConfigUpdateOptions {
  /** A run is active, so only live keys may change. */
  runActive?: boolean;
}

export interface ConfigStore {
  get(): Config; // current effective config
  // validates; throws ConfigError with per-key messages. A key's value is replaced whole.
  update(patch: DeepPartial<Config>, by: 'ui' | 'file', options?: ConfigUpdateOptions): Config;
  onChange(listener: (next: Config, changedKeys: string[]) => void): () => void;
  save(): Promise<void>; // writes config.toml with comments regenerated from the schema
}

/** Type of `LIVE_KEYS`, which src/config exports: e.g. 'pacing.min_gap_s', changeable during a run. */
export type LiveKeys = readonly string[];
