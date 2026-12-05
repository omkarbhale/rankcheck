// The fake Google: answers real Google URLs from fixtures inside Chrome, over CDP Fetch, and fails every
// other non-loopback request. See README.md.
import type { Browser, CDPSession, Protocol } from 'puppeteer-core';
import { createRouter, type RouterOptions } from './router.ts';
import type { Scenario } from './scenarios.ts';

export { captchaInputFocused, captchaReady } from './captcha.ts';
export { FIXTURE_DIR, renderFixture } from './fixtures.ts';
export { launchTestChrome, OFFLINE_CHROME_ARG, testChromeSkip, testExtensionPath } from './launch.ts';
export { CAPTCHA_ORIGIN, CAPTCHA_TARGETS, createRouter } from './router.ts';
export { DEFAULT_SCENARIOS, TARGET_DOMAIN, type Scenario } from './scenarios.ts';

export interface FakeRequest {
  url: string;
  method: string;
  /** fulfilled: answered by the fake; failed: blocked; passed: loopback or non-http, left alone. */
  action: 'fulfilled' | 'failed' | 'passed';
  status: number | null;
}

export interface FakeGoogle {
  /** Every request seen, in order. */
  readonly requests: readonly FakeRequest[];
  /** Problems while intercepting. A test should expect this to stay empty. */
  readonly errors: readonly Error[];
  /** Forget solved captchas, accepted consent and the request log. */
  reset(): void;
}

// Errors that only mean the tab or the browser went away while we were answering it.
const GONE = /Target closed|Session closed|Connection closed|No session|Invalid InterceptionId/i;

/**
 * Intercepts every page of `browser`, including pages and cross-site iframes opened later. New targets are
 * held until interception is on, so even a navigation issued right after `newPage()` cannot reach the network.
 * Interception lasts until the browser closes.
 */
export async function attachFakeGoogle(
  browser: Browser,
  scenarios: Record<string, Scenario> = {},
  options: Omit<RouterOptions, 'scenarios'> = {},
): Promise<FakeGoogle> {
  const router = createRouter({ ...options, scenarios });
  const requests: FakeRequest[] = [];
  const errors: Error[] = [];
  const settingUp: Promise<void>[] = [];

  const report = (error: unknown): void => {
    const failure = error instanceof Error ? error : new Error(String(error));
    if (!GONE.test(failure.message)) errors.push(failure);
  };

  async function answer(session: CDPSession, event: Protocol.Fetch.RequestPausedEvent): Promise<void> {
    const { requestId, request } = event;
    const route = router.route(request.url);
    const entry: FakeRequest = { url: request.url, method: request.method, action: 'passed', status: null };
    requests.push(entry);
    if (route.do === 'continue') {
      await session.send('Fetch.continueRequest', { requestId });
    } else if (route.do === 'fail') {
      entry.action = 'failed';
      await session.send('Fetch.failRequest', { requestId, errorReason: 'NameNotResolved' });
    } else {
      entry.action = 'fulfilled';
      entry.status = route.status;
      if (route.delayMs) await new Promise((resolve) => setTimeout(resolve, route.delayMs));
      await session.send('Fetch.fulfillRequest', {
        requestId,
        responseCode: route.status,
        responseHeaders: Object.entries(route.headers).map(([name, value]) => ({ name, value })),
        body: Buffer.from(route.body, 'utf8').toString('base64'),
      });
    }
  }

  // Auto-attach the children of `parent`; each waits for the debugger until it is intercepted.
  async function watch(parent: CDPSession, type: 'page' | 'iframe'): Promise<void> {
    parent.on('Target.attachedToTarget', (event: Protocol.Target.AttachedToTargetEvent) => {
      const child = parent.connection()?.session(event.sessionId);
      if (child) settingUp.push(intercept(child, event.targetInfo));
    });
    await parent.send('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true,
      filter: [{ type }],
    });
  }

  async function intercept(session: CDPSession, target: Protocol.Target.TargetInfo): Promise<void> {
    try {
      session.on('Fetch.requestPaused', (event) => void answer(session, event).catch(report));
      // Sent together, ahead of the resume: Chrome handles one session's commands in order.
      await Promise.all([
        session.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }),
        watch(session, 'iframe'),
        session.send('Runtime.runIfWaitingForDebugger'),
      ]);
    } catch (error) {
      report(error); // The target stays held (or is gone): better a hanging test than a real request.
      if (!GONE.test(String(error))) console.error(`fake-google: could not intercept ${target.url}: ${error}`);
    }
  }

  const root = await browser.target().createCDPSession();
  await watch(root, 'page');
  await Promise.all(settingUp); // pages that were already open

  return {
    requests,
    errors,
    reset() {
      router.reset();
      requests.length = 0;
      errors.length = 0;
    },
  };
}
