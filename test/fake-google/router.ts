// Pure request routing: URL in, decision out. No browser and no network.
import { FIXTURE_DIR, renderFixture } from './fixtures.ts';
import { DEFAULT_SCENARIOS, type Scenario } from './scenarios.ts';

/** Origin of the fake captcha's iframe: another site than google.com, so Chrome runs it out of process. */
export const CAPTCHA_ORIGIN = 'https://captcha.rankcheck.test';

/** Centres of the fake captcha's controls, in CSS pixels of the top-level /sorry/ page. */
export const CAPTCHA_TARGETS = { button: { x: 160, y: 140 }, input: { x: 160, y: 205 } } as const;

export interface RouterOptions {
  /** Added to, or replacing, DEFAULT_SCENARIOS by query. */
  scenarios?: Record<string, Scenario>;
  /** Used for a query with no scenario. Without it such a search gets a 404 page. */
  fallback?: Scenario;
  fixtureDir?: string;
}

export type Route =
  | { do: 'continue' }
  | { do: 'fail' }
  | { do: 'fulfill'; status: number; headers: Record<string, string>; body: string; delayMs?: number };

export interface Router {
  route(url: string): Route;
  /** Forget solved captchas and accepted consent. */
  reset(): void;
}

const GOOGLE_HOST = /^(?:www\.|consent\.)?google\.(?:com|[a-z]{2}|(?:com|co)\.[a-z]{2})$/;

const isLoopback = (host: string): boolean =>
  host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' || /^127(\.\d{1,3}){3}$/.test(host);

/** 'found-p1 #7' uses the 'found-p1' scenario: lets a test sheet hold many distinct keywords. */
const scenarioName = (query: string): string => query.replace(/ #\w+$/, '');

const html = (body: string, status = 200, delayMs?: number): Route => ({
  do: 'fulfill',
  status,
  headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
  body,
  ...(delayMs ? { delayMs } : {}),
});

const redirect = (location: string): Route => ({
  do: 'fulfill',
  status: 302,
  headers: { location, 'cache-control': 'no-store' },
  body: '',
});

const empty = (status: number): Route => ({ do: 'fulfill', status, headers: {}, body: '' });

const notServed = (what: string): Route =>
  html(`<!doctype html><title>fake-google</title><p>fake-google: ${what.replaceAll('<', '&lt;')}</p>`, 404);

export function createRouter(options: RouterOptions = {}): Router {
  const scenarios: Record<string, Scenario> = { ...DEFAULT_SCENARIOS, ...options.scenarios };
  const dir = options.fixtureDir ?? FIXTURE_DIR;
  const solved = new Set<string>();
  const consented = new Set<string>();

  const lookup = (query: string): Scenario | undefined => {
    const name = scenarioName(query);
    return Object.hasOwn(scenarios, name) ? scenarios[name] : options.fallback;
  };
  const queryOf = (url: string | null): string => (url && URL.parse(url)?.searchParams.get('q')) || '';

  function search(url: URL): Route {
    const query = url.searchParams.get('q') ?? '';
    const scenario = lookup(query);
    if (!scenario) return notServed(`no scenario for query "${query}"`);
    const gated =
      scenario.gate === 'hard-block' ||
      (scenario.gate === 'captcha-once' && !solved.has(query)) ||
      (scenario.gate === 'consent-once' && !consented.has(query));
    if (gated) {
      const interstitial =
        scenario.gate === 'consent-once' ? 'https://consent.google.com/ml' : `${url.origin}/sorry/index`;
      return redirect(`${interstitial}?continue=${encodeURIComponent(url.href)}`);
    }
    const start = Number(url.searchParams.get('start') ?? 0);
    const fixture = scenario.pages[start];
    if (!fixture) return notServed(`no page at start=${start} for query "${query}"`);
    return html(renderFixture(fixture, { query }, dir), 200, scenario.delayMs);
  }

  function sorry(url: URL): Route {
    const continueUrl = url.searchParams.get('continue') ?? `${url.origin}/search`;
    const query = queryOf(continueUrl);
    if (lookup(query)?.gate === 'hard-block') return html(renderFixture('hard-block', {}, dir), 429);
    if (url.searchParams.get('solved') === '1') {
      solved.add(query);
      return redirect(continueUrl);
    }
    return html(renderFixture('captcha', { continueUrl }, dir));
  }

  function consent(url: URL): Route {
    const continueUrl = url.searchParams.get('continue') ?? 'https://www.google.com/search';
    if (url.pathname === '/save') {
      consented.add(queryOf(continueUrl));
      return redirect(continueUrl);
    }
    return html(renderFixture('consent', { continueUrl }, dir));
  }

  return {
    route(raw) {
      const url = URL.parse(raw);
      if (!url) return { do: 'fail' };
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return { do: 'continue' };
      if (isLoopback(url.hostname)) return { do: 'continue' };
      if (url.origin === CAPTCHA_ORIGIN) {
        if (url.pathname === '/recaptcha/api2/anchor') return html(renderFixture('captcha-frame', {}, dir));
        return empty(url.pathname === '/favicon.ico' ? 204 : 404);
      }
      if (url.protocol !== 'https:' || !GOOGLE_HOST.test(url.hostname)) return { do: 'fail' };
      if (url.hostname.startsWith('consent.')) {
        return url.pathname === '/favicon.ico' ? empty(204) : consent(url);
      }
      if (url.pathname === '/search') return search(url);
      if (url.pathname.startsWith('/sorry/')) return sorry(url);
      if (url.pathname === '/favicon.ico') return empty(204);
      return notServed(`${url.pathname} is not served`); // includes /goto and /url: a result click
    },
    reset() {
      solved.clear();
      consented.clear();
    },
  };
}
