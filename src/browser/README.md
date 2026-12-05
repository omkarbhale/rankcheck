# src/browser

Owned by WP4 in [docs/work-packages.md](../../docs/work-packages.md).

Import from `index.ts`.

| Export | Use |
|---|---|
| `createBrowserSession(options)` | The `BrowserSession`. `options` takes `analyseSource` and `decorateSource` (`SERP_ANALYSE_SOURCE`, `SERP_DECORATE_SOURCE` from `src/serp`). |
| `preflight` | The `Preflight`. It starts its own browser on the worker profile, so do not call it while a run holds that profile. |
| `copyFromChromeProfiles`, `downloadExtension`, `copyExtension`, `readExtensionFolder` | The setup screen's three ways to fill `extension.path`: copy from the friend's Chrome, download (only after a click), or a chosen folder. |
| `discoverChrome` | Chrome discovery in the order of the design. |

## Behaviour a caller can rely on

- `launch` does not throw when the extension cannot be loaded. `LaunchResult.extension` says so, and `extension.required` is the caller's decision.
- `navigate` throws for a URL outside the allowlist and takes absolute URLs only. A failed load is returned in `NavOutcome.error`, not thrown.
- Requests to blocked domains and to Google's `/goto` and `/url` fail with `net::ERR_BLOCKED_BY_CLIENT`. The browser blocks the union of what its open tabs asked for, and keeps it, with the site list, across `close` and `launch` of the same session.
- `relaunchHeaded` replaces the browser: earlier tabs are dead. It sets no viewport override, so the person sees the whole page in their window.

## Tests against the fake Google

`options.onBrowserLaunched(browser)` receives every browser the session starts, including the one `relaunchHeaded` opens, and is awaited before any navigation:

```ts
const session = createBrowserSession({
  analyseSource: SERP_ANALYSE_SOURCE,
  decorateSource: SERP_DECORATE_SOURCE,
  showWindow: false, // keeps relaunchHeaded headless
  onBrowserLaunched: (browser) => attachFakeGoogle(browser, scenarios),
});
```

Pass `OFFLINE_CHROME_ARG` in `chrome.extra_args`. While the fake is attached it answers each request before the request guard sees it, so a blocked request fails or 404s in the fake's way. The guard's own tests run without the fake.

Browser tests need `RANKCHECK_TEST_CHROME`. The real-extension tests also need `RANKCHECK_TEST_EXTENSION`.
