// The Setup check's actions (docs/design.md): fill the extension folder, show Google's consent page and reset the
// search profile. Implemented by the application (src/app), used by the server.
import type { HandoffChannel } from './handoff.ts';

export interface SetupInfo {
  extension: {
    /** The folder rankcheck loads, `extension.path`. */
    folder: string;
    /** True: `extension.path` is set to a folder of the person's own, which the actions never write to. */
    custom: boolean;
    /** Version of the unpacked extension in `folder`; null when there is none. */
    version: string | null;
    /** Newest version installed in the person's own Chrome; null when they do not have it. */
    inChrome: string | null;
  };
  profileDir: string;
}

/** What an action did, or why not, in words for the person. */
export interface SetupResult {
  ok: boolean;
  message: string;
}

export interface SetupActions {
  info(): Promise<SetupInfo>;
  copyExtension(): Promise<SetupResult>; // from the person's own Chrome, which is only read
  downloadExtension(): Promise<SetupResult>; // from the Web Store: only after a click
  useExtensionFolder(folder: string): Promise<SetupResult>; // copies a chosen unpacked extension
  resetProfile(): Promise<SetupResult>; // sets the worker profile aside; the next start makes a fresh one
  /**
   * Runs one search in the worker profile. If Google asks for consent (or a captcha) first, `waiting` is called and
   * the page is shown over `channel` until the person has answered it or `signal` aborts.
   */
  consent(channel: HandoffChannel, signal: AbortSignal, waiting: () => void): Promise<SetupResult>;
}
