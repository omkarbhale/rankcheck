// What the fake Google does for each query. The query text is the scenario name.

export interface Scenario {
  /** Fixture name (file in test/fixtures/serp without '.html') per `start` offset. */
  pages: Record<number, string>;
  /**
   * captcha-once: searches redirect to /sorry/ until the fake captcha is solved, then serve `pages`.
   * consent-once: searches redirect to consent.google.com until accepted, then serve `pages`.
   * hard-block: searches redirect to a /sorry/ page without a captcha, answered with HTTP 429.
   */
  gate?: 'captcha-once' | 'consent-once' | 'hard-block';
  /** Delay before a results page is answered. */
  delayMs?: number;
}

const serp = (page1: string, page2?: string): Scenario => ({
  pages: page2 === undefined ? { 0: page1 } : { 0: page1, 10: page2 },
});

/** The domain the fixtures rank (or leave out). */
export const TARGET_DOMAIN = 'example.com';

export const DEFAULT_SCENARIOS: Readonly<Record<string, Scenario>> = {
  'found-p1': serp('results-p1', 'plain-p2'), // example.com first at 4
  'found-p2': serp('plain-p1', 'results-p2'), // example.com first at 13
  'not-found': serp('plain-p1', 'plain-p2'),
  sitelinks: serp('sitelinks', 'plain-p2'),
  corrected: serp('corrected', 'plain-p2'),
  'no-results': serp('no-results'),
  'layout-change': serp('layout-change'),
  static: serp('static'), // never changes after load, so the extension does not number it
  'consent-dialog': serp('consent-dialog'),
  unexpected: serp('unexpected'),
  slow: { ...serp('results-p1', 'plain-p2'), delayMs: 3000 },
  'captcha-once': { ...serp('results-p1', 'plain-p2'), gate: 'captcha-once' },
  consent: { ...serp('results-p1', 'plain-p2'), gate: 'consent-once' },
  'hard-block': { pages: {}, gate: 'hard-block' },
};
