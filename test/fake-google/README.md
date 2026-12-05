# test/fake-google

Owned by WPF in [docs/work-packages.md](../../docs/work-packages.md).

A fake Google for tests. Chrome asks for real `https://www.google.com/…` URLs, and the answers come from [test/fixtures/serp](../fixtures/serp/README.md) through CDP `Fetch` inside that Chrome. Because the URLs are real, the real rank extension runs as it does on the live site. Every other non-loopback request is failed.

## Use

```ts
import { attachFakeGoogle, launchTestChrome, testChromeSkip } from '../fake-google/index.ts';

test('…', { skip: testChromeSkip() }, async () => {
  const browser = await launchTestChrome(); // or any puppeteer Browser, connected over a pipe or a socket
  const fake = await attachFakeGoogle(browser);
  const page = await browser.newPage();
  await page.goto('https://www.google.com/search?q=found-p2');
  // …
  assert.deepEqual(fake.errors, []);
  await browser.close();
});
```

`attachFakeGoogle(browser, scenarios?, options?)`:

- covers pages already open, pages opened later and their cross-site iframes. A new target is held until its interception is on, so navigating right after `newPage()` is safe;
- adds `scenarios` to the built-in ones (`Record<query, Scenario>`, see `scenarios.ts`); `options.fallback` answers any other query, and `options.fixtureDir` reads fixtures from elsewhere;
- returns `requests` (every request seen, with `action` `fulfilled`, `failed` or `passed`), `errors`, and `reset()`, which forgets solved captchas and consent and clears both lists.

Interception lasts until the browser closes. There is no detach, because detaching would let requests reach the network.

**Offline guard.** Interception covers pages and iframes, not service workers or WebSockets. `launchTestChrome()` therefore also stops every host name from resolving. A test that launches Chrome another way must pass `OFFLINE_CHROME_ARG` to it (for `BrowserSession`, through `chrome.extra_args`).

## Scenarios

The query is the scenario name. A suffix `" #<word>"` is ignored when choosing it, so `found-p1 #1`, `found-p1 #2`… give a test sheet distinct keywords. Captcha and consent state is kept per full query. The target domain in the fixtures is `example.com` (`TARGET_DOMAIN`).

| Query | What happens |
|---|---|
| `found-p1` | `example.com` is first at 4 (also `shop.example.com` at 6); page 2 does not have it |
| `found-p2` | not on page 1; first at 13 on page 2 |
| `not-found` | on neither page |
| `sitelinks` | `example.com` at 1 with sitelinks and chips, `uk.example.com` at 3 |
| `corrected` | "Showing results for running shoes"; `example.com` at 2 |
| `no-results` | no results |
| `layout-change` | four result titles, no `SC7lYd` item |
| `static` | three results on a page that never changes after load, so the extension does not number it until something touches the DOM |
| `slow` | the `found-p1` pages, each answered after 3 s |
| `captcha-once` | redirects to `/sorry/` until the fake captcha is solved, then the `found-p1` pages |
| `consent` | redirects to `consent.google.com` until a button (`#accept`) is pressed, then the `found-p1` pages |
| `consent-dialog` | the in-page "Before you continue" dialog |
| `hard-block` | redirects to `/sorry/`, answered with HTTP 429 and no captcha |
| `unexpected` | a page that is none of the above |

A query with no scenario, or a `start` with no page, gets a 404 page saying so.

## The fake captcha

`/sorry/index` holds `#captcha-form` with an iframe from `https://captcha.rankcheck.test` (`CAPTCHA_ORIGIN`), another site than Google, so it runs out of process like reCAPTCHA. The iframe is also answered by the interception; nothing listens on that name.

- `CAPTCHA_TARGETS.button` is the centre of the button, in CSS pixels of the top page. A real or CDP-dispatched click (not `element.click()`) marks the check solved, and the page returns to the results.
- `CAPTCHA_TARGETS.input` is the centre of a text input in the same iframe. What is typed there appears in `#fg-typed` on the top page, so a test can check input without reaching into the iframe.

## Environment variables

| Variable | Meaning |
|---|---|
| `RANKCHECK_TEST_CHROME` | Chrome or Chromium executable. Browser tests are skipped without it. |
| `RANKCHECK_TEST_EXTENSION` | Folder with an unpacked copy of "Google rank checker". The real-extension tests are skipped without it. The extension has no licence file, so it is not in this repository. |

With the Ubuntu Chromium snap (`/snap/bin/chromium`), the extension folder must be somewhere the snap can read: not under a hidden folder and not under `/tmp`. `~/snap/chromium/common/` works.
