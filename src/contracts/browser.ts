import type { Config } from './config.ts';
import type { Decoration, SerpAnalysis, SerpPageScriptOptions } from './serp.ts';

export interface LaunchResult {
  chromePath: string;
  chromeVersion: string;
  extension: ExtensionState;
}

export interface ExtensionState {
  loaded: boolean;
  id: string | null;
  version: string | null;
  error?: string;
}

export interface BrowserSession {
  launch(cfg: Config): Promise<LaunchResult>; // headless worker, pipe, prefs, extension load
  setSiteList(domains: string[]): Promise<void>; // seeds the extension's chrome.storage.sync
  openTab(): Promise<SearchTab>;
  relaunchHeaded(url: string): Promise<SearchTab>; // hand-off fallback
  close(): Promise<void>;
  onDisconnected(listener: () => void): () => void;
}

export interface NavOutcome {
  finalUrl: string;
  httpStatus: number | null;
  loadMs: number;
  error?: string;
}

export interface SearchTab {
  readonly id: string;
  navigate(url: string, referrer?: string): Promise<NavOutcome>; // enforces the navigation allowlist
  settle(cfg: Config): Promise<void>; // network quiet + extension numbers present (bounded)
  analyse(opts: SerpPageScriptOptions): Promise<SerpAnalysis>;
  decorate(d: Decoration): Promise<void>;
  screenshot(absPath: string, s: Config['screenshot']): Promise<void>;
  setBlockedDomains(domains: string[]): Promise<void>; // + Google click redirectors, always
  cdp(): CdpSessionLike; // raw session for the hand-off bridge
  close(): Promise<void>;
}

export interface CdpSessionLike {
  send(method: string, params?: object): Promise<any>;
  on(event: string, listener: (params: any) => void): void;
  off(event: string, listener: (params: any) => void): void;
}

export interface PreflightCheck {
  id: string;
  ok: boolean;
  detail: string;
  fix?: string;
}

export type Preflight = (cfg: Config) => Promise<PreflightCheck[]>;
