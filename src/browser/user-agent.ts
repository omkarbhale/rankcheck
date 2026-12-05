// New headless Chrome calls itself `HeadlessChrome` in the user agent. This builds the override that removes that.
import type { Browser, Protocol } from 'puppeteer-core';

export interface UserAgentOverride {
  userAgent: string;
  userAgentMetadata?: Protocol.Emulation.UserAgentMetadata;
}

/**
 * Overriding the user agent alone makes Chrome stop sending the `Sec-CH-UA` client hints and empties
 * `navigator.userAgentData`, which no ordinary Chrome does. So the browser's own values are read first and
 * handed back with the override. They exist only on a secure page; `chrome://version` is one and needs no network.
 */
export async function userAgentOverride(browser: Browser): Promise<UserAgentOverride> {
  const userAgent = (await browser.userAgent()).replace('HeadlessChrome', 'Chrome');
  const page = await browser.newPage();
  try {
    await page.goto('chrome://version');
    const userAgentMetadata = await page.evaluate(async () => {
      const data = await (navigator as any).userAgentData?.getHighEntropyValues([
        'architecture',
        'bitness',
        'formFactors',
        'fullVersionList',
        'model',
        'platformVersion',
        'wow64',
      ]);
      return data as Protocol.Emulation.UserAgentMetadata | undefined;
    });
    return userAgentMetadata ? { userAgent, userAgentMetadata } : { userAgent };
  } finally {
    await page.close();
  }
}
