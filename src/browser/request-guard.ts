// Fails every request the worker browser must never make.
//
// One `Fetch` interception on the browser target, not `Network.setBlockedURLs` per tab: in Chromium 157
// `setBlockedURLs` stopped sub-resources but let a blocked top-level navigation, and a server redirect to a blocked
// address, reach the network. Per-tab interception also misses a link that opens a new window. Browser-wide
// interception covered all of these, and fails them with net::ERR_BLOCKED_BY_CLIENT.
import type { Browser, CDPSession } from 'puppeteer-core';
import { blockableDomains, blockPatterns, isBlockedRequest } from './guards.ts';

export class RequestGuard {
  readonly #cdp: CDPSession;
  readonly #googleDomain: string;
  /** Each tab's row domains. The browser blocks their union, since tabs can be on different rows. */
  readonly #byOwner = new Map<string, string[]>();
  #blocked: string[] = [];

  private constructor(cdp: CDPSession, googleDomain: string) {
    this.#cdp = cdp;
    this.#googleDomain = googleDomain;
    cdp.on('Fetch.requestPaused', ({ requestId, request }) => {
      const answer = isBlockedRequest(request.url, this.#blocked)
        ? cdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' })
        : cdp.send('Fetch.continueRequest', { requestId });
      answer.catch(() => {}); // the requesting page is gone
    });
  }

  /** The redirectors are blocked from the start; `domains` carries over those of a replaced browser. */
  static async install(browser: Browser, googleDomain: string, domains: string[]): Promise<RequestGuard> {
    const guard = new RequestGuard(await browser.target().createCDPSession(), googleDomain);
    await guard.set('', domains);
    return guard;
  }

  get domains(): string[] {
    return this.#blocked;
  }

  async set(owner: string, domains: string[]): Promise<void> {
    // The first tab to name its domains takes over from the carried ones.
    if (owner) this.#byOwner.delete('');
    this.#byOwner.set(owner, domains);
    await this.#apply();
  }

  async release(owner: string): Promise<void> {
    if (this.#byOwner.delete(owner)) await this.#apply();
  }

  async #apply(): Promise<void> {
    this.#blocked = blockableDomains([...this.#byOwner.values()].flat(), this.#googleDomain);
    await this.#cdp.send('Fetch.enable', {
      patterns: blockPatterns(this.#blocked).map((urlPattern) => ({ urlPattern })),
    });
  }
}
