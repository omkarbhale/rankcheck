// The Setup check's actions (docs/design.md, "The rank-number extension" and "Anti-flagging behaviour"): fill the
// extension folder, show Google's consent page in the live view, and set the search profile aside.
import { rename, stat } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  chromeUserDataDir,
  copyExtension,
  downloadExtension,
  findInChromeProfiles,
  readExtensionFolder,
  type ExtensionFolder,
} from '../browser/index.ts';
import { expandPath, SCHEMA, systemPathContext } from '../config/index.ts';
import type {
  BrowserSession,
  Config,
  ConfigStore,
  HandoffBridge,
  HandoffChannel,
  Policy,
  SearchTab,
  SerpKind,
  SetupActions,
  SetupResult,
} from '../contracts/index.ts';
import { localTime, searchUrl } from '../engine/row.ts';

export interface SetupOptions {
  config: ConfigStore;
  /** The application's one policy: the consent step is a search like any other. */
  policy: Policy;
  bridge: HandoffBridge;
  createSession(): BrowserSession;
  /** The person's own Chrome profiles, only ever read. Default: where Chrome keeps them. */
  chromeUserData?: string | null;
  /** The folder rankcheck fills. Default: the one `extension.path = ""` stands for. */
  extensionDir?: string;
  fetch?: typeof fetch;
  /** How often the consent page is looked at. */
  pollMs?: number;
}

export interface Setup extends SetupActions {
  /** First-time setup: copies the extension from the person's Chrome when the folder holds none. */
  copyIfMissing(): Promise<SetupResult | null>;
}

/** The search shown when no canary keyword is set. Only its consent page matters. */
const CONSENT_QUERY = 'weather';

const same = (a: string, b: string): boolean => {
  const fold = (p: string) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  return fold(a) === fold(b);
};

const within = (parent: string, child: string): boolean => {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
};

const exists = (file: string): Promise<boolean> =>
  stat(file).then(
    () => true,
    () => false,
  );

const done = (message: string): SetupResult => ({ ok: true, message });
const refused = (message: string): SetupResult => ({ ok: false, message });

export function createSetup(options: SetupOptions): Setup {
  const { config, policy, bridge } = options;
  const userData = options.chromeUserData === undefined ? chromeUserDataDir() : options.chromeUserData;
  const ownDir =
    options.extensionDir ?? expandPath(SCHEMA.extension.path.emptyPath as string, systemPathContext()).path;

  const folderOf = (dir: string): Promise<ExtensionFolder | null> => readExtensionFolder(dir).catch(() => null);

  const inChrome = async (cfg: Config) => (userData ? findInChromeProfiles(cfg.extension.store_id, userData) : null);

  /** The three ways of filling write to rankcheck's own folder only, never to one the person named. */
  const filling = async (fill: (cfg: Config, dest: string) => Promise<SetupResult>): Promise<SetupResult> => {
    const cfg = config.get();
    if (!same(cfg.extension.path, ownDir)) {
      return refused(`The extension.path setting names your own folder, ${cfg.extension.path}: clear it first.`);
    }
    return fill(cfg, cfg.extension.path);
  };

  const filled = (how: string, extension: ExtensionFolder): SetupResult =>
    done(`${how} ${extension.name} ${extension.version} into ${extension.path}.`);

  const copyExtensionFromChrome = (): Promise<SetupResult> =>
    filling(async (cfg, dest) => {
      const found = await inChrome(cfg);
      if (!found) return refused('The rank extension was not found in your Chrome. Install it there, or download it.');
      return filled('Copied', await copyExtension(found.path, dest));
    });

  const kindOf = async (tab: SearchTab, cfg: Config): Promise<SerpKind | null> => {
    try {
      const analysis = await tab.analyse({
        resultSelector: cfg.serp.result_selector,
        startParam: cfg.serp.start_param,
        nextLinkSelector: cfg.serp.next_link_selector,
      });
      return analysis.kind;
    } catch {
      return null; // the page is navigating
    }
  };

  const isResults = (kind: SerpKind | null): boolean => kind === 'results' || kind === 'no-results';

  async function consentOn(
    tab: SearchTab,
    cfg: Config,
    channel: HandoffChannel,
    signal: AbortSignal,
    waiting: () => void,
  ): Promise<SetupResult> {
    const nav = await tab.navigate(searchUrl(cfg, cfg.canary.keyword.trim() || CONSENT_QUERY));
    if (nav.error) return refused(`Google could not be reached: ${nav.error}`);
    // No site list is seeded, so there are no extension numbers to wait for.
    await tab.settle({ ...cfg, extension: { ...cfg.extension, wait_ms: 0 } });
    let kind = await kindOf(tab, cfg);
    if (kind !== 'captcha' && nav.httpStatus === 429) kind = 'hard-block';
    const decision = policy.report({ t: 'page-loaded', kind: kind ?? 'unexpected', at: Date.now() });
    if (kind === 'hard-block') return refused('Google blocked this network. Try again tomorrow.');
    if (decision.action === 'stop-run') return refused('Google keeps asking for captchas. Try again later.');
    if (isResults(kind)) return done('Google shows no consent page: there is nothing to answer.');
    if (kind !== 'consent' && kind !== 'captcha') return refused('Google showed an unexpected page.');

    const asked = Date.now();
    const deadline = asked + cfg.captcha.solve_timeout_s * 1000;
    waiting();
    await bridge.start(tab, channel);
    let outcome: 'resolved' | 'timeout' | 'stopped' = 'stopped';
    let blocked = false;
    try {
      while (!signal.aborted) {
        const now = await kindOf(tab, cfg);
        if (isResults(now)) {
          outcome = 'resolved';
          break;
        }
        blocked = now === 'hard-block';
        if (blocked) break;
        if (Date.now() >= deadline) {
          outcome = 'timeout';
          break;
        }
        await delay(options.pollMs ?? 500, undefined, { signal }).catch(() => {});
      }
    } finally {
      await bridge.stop().catch(() => {});
      channel.send({ type: 'ended', outcome });
    }
    if (blocked) {
      policy.report({ t: 'page-loaded', kind: 'hard-block', at: Date.now() });
      return refused('Google blocked this network. Try again tomorrow.');
    }
    if (outcome === 'timeout') return refused('The page was not answered in time.');
    if (outcome === 'stopped') return refused('Cancelled.');
    if (kind === 'captcha') policy.report({ t: 'captcha-solved', at: Date.now(), waitedMs: Date.now() - asked });
    return done('Answered. The search profile remembers it.');
  }

  return {
    async info() {
      const cfg = config.get();
      const own = await inChrome(cfg);
      const [current, theirs] = await Promise.all([folderOf(cfg.extension.path), own && folderOf(own.path)]);
      return {
        extension: {
          folder: cfg.extension.path,
          custom: !same(cfg.extension.path, ownDir),
          version: current?.version ?? null,
          inChrome: theirs?.version ?? null,
        },
        profileDir: cfg.chrome.profile_dir,
      };
    },

    copyExtension: copyExtensionFromChrome,

    downloadExtension: () =>
      filling(async (cfg, dest) =>
        filled('Downloaded', await downloadExtension(cfg.extension.store_id, dest, { fetch: options.fetch })),
      ),

    useExtensionFolder: (folder) =>
      // "Copy as path" in Explorer puts quotes around the path.
      filling(async (_cfg, dest) =>
        filled('Copied', await copyExtension(path.resolve(folder.replace(/^"(.*)"$/, '$1')), dest)),
      ),

    async resetProfile() {
      const dir = path.resolve(config.get().chrome.profile_dir);
      if (userData && (within(userData, dir) || within(dir, userData))) {
        return refused(`${dir} is your own Chrome's folder, which rankcheck never changes.`);
      }
      if (!(await exists(dir))) return done('There is no search profile yet, so it is already fresh.');
      if (!(await exists(path.join(dir, 'Local State'))) && !(await exists(path.join(dir, 'Default')))) {
        return refused(`${dir} does not look like a Chrome profile, so it was left alone.`);
      }
      // Set aside rather than deleted: nothing is lost if the setting pointed somewhere unexpected.
      const aside = `${dir}.old-${localTime(Date.now()).replace(/\D/g, '')}`;
      try {
        await rename(dir, aside);
      } catch (error) {
        return refused(`The profile is in use or locked: ${(error as Error).message}`);
      }
      return done(`The search profile is reset. The old one is kept in ${aside}; delete it when you like.`);
    },

    async consent(channel, signal, waiting) {
      const cfg = config.get();
      policy.reconfigure(cfg);
      const allowed = policy.canResume(Date.now());
      if (!allowed.ok) {
        return refused(`No search now (${allowed.reason}). Try again after ${localTime(allowed.untilMs)}.`);
      }
      const session = options.createSession();
      try {
        await session.launch(cfg);
        return await consentOn(await session.openTab(), cfg, channel, signal, waiting);
      } finally {
        await session.close().catch(() => {}); // Chrome writes the answer to the profile on the way out
      }
    },

    async copyIfMissing() {
      const cfg = config.get();
      if (!same(cfg.extension.path, ownDir) || (await folderOf(cfg.extension.path))) return null;
      if (!(await inChrome(cfg))) return null;
      return copyExtensionFromChrome();
    },
  };
}
