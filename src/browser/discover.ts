// Finds the installed Chrome, in the order given in docs/design.md ("Stack and packaging").
import { execFile } from 'node:child_process';
import { statSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

export interface FoundChrome {
  path: string;
  source: 'config' | 'install-dir' | 'registry';
}

/** What discovery reads from the machine. Tests replace it to exercise the Windows order on any platform. */
export interface DiscoverHost {
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
  isFile(file: string): boolean;
  /** Default value of a registry key, or null when the key is absent. */
  readRegistryDefault(key: string): Promise<string | null>;
}

const APP_PATHS = 'Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe';
export const REGISTRY_KEYS = [`HKCU\\${APP_PATHS}`, `HKLM\\${APP_PATHS}`] as const;

/** Reads the default value out of `reg query <key> /ve` output. The value name is localised, the type is not. */
export function parseRegQuery(output: string): string | null {
  const match = /\bREG_(?:EXPAND_)?SZ\s+(.+?)\s*$/m.exec(output);
  return match ? match[1]!.replace(/^"(.*)"$/, '$1') : null;
}

export const realHost: DiscoverHost = {
  platform: process.platform,
  env: process.env,
  isFile(file) {
    try {
      return statSync(file).isFile();
    } catch {
      return false;
    }
  },
  async readRegistryDefault(key) {
    try {
      const { stdout } = await promisify(execFile)('reg', ['query', key, '/ve'], { windowsHide: true });
      return parseRegQuery(stdout);
    } catch {
      return null; // key absent, or reg.exe not allowed
    }
  },
};

/** The standard install locations, most preferred first. */
export function installCandidates(host: Pick<DiscoverHost, 'platform' | 'env'>): string[] {
  if (host.platform === 'win32') {
    return ['ProgramFiles', 'ProgramFiles(x86)', 'LOCALAPPDATA'].flatMap((name) => {
      const base = host.env[name];
      return base ? [path.win32.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe')] : [];
    });
  }
  // Not a target platform; these keep development and Linux CI working without a config.
  if (host.platform === 'darwin') return ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'];
  return ['/opt/google/chrome/chrome', '/usr/bin/google-chrome-stable', '/usr/bin/google-chrome'];
}

/**
 * `chrome.path` wins when set. A configured path that does not exist yields null rather than silently picking
 * another Chrome than the one asked for.
 */
export async function discoverChrome(configured: string, host: DiscoverHost = realHost): Promise<FoundChrome | null> {
  if (configured) return host.isFile(configured) ? { path: configured, source: 'config' } : null;
  for (const candidate of installCandidates(host)) {
    if (host.isFile(candidate)) return { path: candidate, source: 'install-dir' };
  }
  if (host.platform === 'win32') {
    for (const key of REGISTRY_KEYS) {
      const value = await host.readRegistryDefault(key);
      if (value && host.isFile(value)) return { path: value, source: 'registry' };
    }
  }
  return null;
}

export function chromeNotFoundMessage(configured: string): string {
  return configured
    ? `Chrome was not found at chrome.path: ${configured}`
    : 'Google Chrome was not found in the usual install folders or the registry';
}
