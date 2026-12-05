/** Thrown when a config update or file fails validation. */
export class ConfigError extends Error {
  /** Message per dotted config key, e.g. `{ 'pacing.min_gap_s': 'must be a number' }`. */
  readonly errors: Record<string, string>;

  constructor(errors: Record<string, string>) {
    const lines = Object.entries(errors).map(([key, message]) => `${key}: ${message}`);
    super(`invalid configuration: ${lines.join('; ')}`);
    this.name = 'ConfigError';
    this.errors = errors;
  }
}

/** Thrown when the output workbook cannot be replaced because another program holds it open. */
export class WorkbookLockedError extends Error {
  readonly path: string;

  constructor(path: string, options?: ErrorOptions) {
    super(`workbook is locked by another program: ${path}`, options);
    this.name = 'WorkbookLockedError';
    this.path = path;
  }
}
