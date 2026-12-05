# Evidence: loading an extension into headless Chrome

Question: can the headless browser that rankcheck drives load the friend's rank-number extension, so the numbers are drawn on the page and appear in screenshots? If so, which loading route still works on current Chrome?

Answer: **yes, through the DevTools protocol command `Extensions.loadUnpacked`, sent over a `--remote-debugging-pipe` connection to a Chrome started with `--enable-unsafe-extension-debugging`.** It works in new headless mode on branded Google Chrome 158 and on Chrome for Testing 158. The `--load-extension` command-line switch no longer works on branded Chrome, with or without the feature-flag workaround that circulated in 2025.

Spikes ran on 2026-12-05 against Google Chrome 158.0.8127.107 (current stable) and Chrome for Testing 158.0.8127.107, on Linux (WSL2). The extension-loading switch is gated by brand, not by operating system (see the Chromium announcement below), so the same result is expected on Windows. Work package WP13 confirms it on the friend's machine as part of the preflight check.

## Background

- Since Chrome 132, `--headless` runs the "new" headless mode, which is the full Chrome browser without a window. The old headless implementation now ships separately as `chrome-headless-shell`: [Chrome Headless mode](https://developer.chrome.com/docs/chromium/headless), [Removing `--headless=old` from Chrome](https://developer.chrome.com/blog/removing-headless-old-from-chrome).
- From Chrome 137, branded Chrome builds ignore `--load-extension`. Chromium and Chrome for Testing were said to keep it: [PSA: Removing `--load-extension` flag in Chrome branded builds](https://groups.google.com/a/chromium.org/g/chromium-extensions/c/1-g8EFx2BBY/m/S0ET5wPjCAAJ).
- The replacement for automation is the CDP `Extensions` domain. `Extensions.loadUnpacked` exists only on a pipe connection with `--enable-unsafe-extension-debugging` set: [CDP Extensions domain](https://chromedevtools.github.io/devtools-protocol/tot/Extensions/). Puppeteer wraps it as `enableExtensions` and `browser.installExtension()`: [Puppeteer: Chrome extensions](https://pptr.dev/guides/chrome-extensions).
- From Chrome 136, `--remote-debugging-port` and `--remote-debugging-pipe` are ignored when Chrome uses its default user data directory. A separate `--user-data-dir` is required: [Changes to remote debugging switches to improve security](https://developer.chrome.com/blog/remote-debugging-port). rankcheck uses a dedicated profile anyway.

## Method

The spike used a test extension: a Manifest V3 content script that numbers every `#rso a h3` result as `start + i + 1`, as the real extension does, and marks `<html data-spike-ext="ran">`. A local HTTP server served a fake results page. For each route, Chrome was started headless with a fresh profile. The spike opened `http://127.0.0.1:<port>/?q=test&start=10`, waited 2.5 s, and read the marker and the badges through `Runtime.evaluate`. It also took a screenshot.

The raw-pipe variant does the following, with no library in between:

```js
// Chrome reads CDP from fd 3 and writes to fd 4; messages are NUL-terminated JSON.
const chrome = spawn(chromeBin, ['--headless', `--user-data-dir=${profile}`, '--remote-debugging-pipe',
  '--enable-unsafe-extension-debugging', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
await send('Extensions.loadUnpacked', { path: extDir });          // -> { id: 'gjphamblockmkepgaooenchlhfachigd' }
const { targetId } = await send('Target.createTarget', { url });   // then attach, evaluate, screenshot
```

A second variant used `puppeteer-core` 26.0.0 with `pipe: true, enableExtensions: [extDir]`. In that variant, the spike also loaded the real "Google rank checker" 0.8.1 package, downloaded from the Chrome Web Store, and ran it against live Google results (see [rank-extension.md](rank-extension.md)).

## Results

| Chrome build | Route | Extension ran in headless page |
|---|---|---|
| Google Chrome 158 (branded) | `--load-extension=<dir>` | **no** |
| Google Chrome 158 (branded) | `--load-extension` + `--disable-features=DisableLoadExtensionCommandLineSwitch` | **no** |
| Google Chrome 158 (branded) | `Extensions.loadUnpacked` over pipe (+ `--enable-unsafe-extension-debugging`) | **yes**: badges 11, 12, 13 |
| Google Chrome 158 (branded) | puppeteer-core `enableExtensions: [dir]` (uses the same CDP command) | **yes** |
| Google Chrome 158 (branded) | profile from an earlier `Extensions.loadUnpacked` run, relaunched without loading | **no**: the CDP load does not persist |
| Chrome for Testing 158 | `--load-extension=<dir>` (with and without a 4 s wait before navigating) | **no** |
| Chrome for Testing 158 | `--load-extension` + `--disable-features=DisableLoadExtensionCommandLineSwitch` | **yes** |
| Chrome for Testing 158 | `Extensions.loadUnpacked` over pipe | **yes** |
| Google Chrome 158 (branded) | real Web Store package of "Google rank checker" 0.8.1, loaded unpacked via puppeteer-core | **yes**: numbers drawn on live Google results |

Other observations from the same runs:

- **Screenshots show the extension's numbers.** `Page.captureScreenshot` of the headless page includes the injected badges. The extension draws its numbers with CSS `::before { content: attr(data-rank) }`, and those also render in the capture.
- **Web Store copies load unpacked.** The Web Store package contains a `_metadata/` folder, and Chrome loaded it unpacked anyway. Chrome deleted `_metadata/` from the folder on first load. rankcheck's copy step should leave `_metadata/` out, so the copied folder stays unchanged.
- **The extension's storage can be seeded from the automation side.** The test evaluated `chrome.storage.sync.set(...)` in the extension's service worker (puppeteer `browser.waitForTarget(t => t.type() === 'service_worker')`, then `worker.evaluate`). This matters because the real extension numbers nothing until at least one site is configured.
- **Headless shows itself in the user agent.** New headless sends `HeadlessChrome/158.0.0.0` in both `navigator.userAgent` and the `User-Agent` request header. The `Sec-CH-UA` client-hint brands were already `"Chromium", "Not.A/Brand", "Google Chrome"`. `Emulation.setUserAgentOverride` (or puppeteer `page.setUserAgent`) with `HeadlessChrome` replaced by `Chrome` fixes both the header and `navigator.userAgent`.
- **`navigator.webdriver` was `true`** on the raw-pipe launch. It became `false` with `--disable-blink-features=AutomationControlled` and without Puppeteer's default `--enable-automation`.
- **Fixture pages at Google URLs work offline.** A fixture page answered by request interception (puppeteer `page.setRequestInterception`, which is CDP `Fetch`) at `https://www.google.com/search?q=rankcheck-preflight&start=10` was numbered by the real extension: 11, 12, 13, with the subdomain result highlighted. That happened once the page changed its DOM after load (see [rank-extension.md](rank-extension.md#how-the-extension-numbers-results-from-its-source)). No request left the machine; the only other request, for `favicon.ico`, was aborted. This is how rankcheck's preflight and tests exercise the real extension without contacting Google.
- **Focus and visibility are normal.** `document.hasFocus()` returned `true` and `visibilityState` returned `visible` in headless, with focus emulation on.

## Evidence for the captcha hand-off

These were tested in the same session, because the hand-off design depends on them:

- `Page.startScreencast` delivers JPEG frames from a headless page: 3 frames in 1 s on a static page, with metadata `deviceWidth 1200, deviceHeight 800, pageScaleFactor 1, offsetTop 0`. More frames come when the page changes.
- `Input.dispatchMouseEvent` (`mouseMoved`, `mousePressed`, `mouseReleased`), sent to the top-level page session at page coordinates, clicked a button inside a **cross-site iframe**. `Target.getTargets` listed that iframe as a separate `iframe` target, so it ran out of process, which is how the reCAPTCHA widget runs. The iframe reported the click to its parent through `postMessage`.

## Routes not taken

- **`--load-extension`**: dead on branded Chrome. On Chrome for Testing it works only behind an undocumented feature switch that can disappear in any release.
- **Chrome for Testing or Chromium instead of the installed Chrome**: possible without admin rights. Chrome for Testing is a zip download. It does not auto-update, though, and the brief asks to use the installed Chrome. rankcheck keeps Chrome for Testing as a documented fallback through `chrome.path` (see [design.md](../design.md#stack-and-packaging)). It still loads the extension through the same CDP route.
- **Install the extension into the dedicated profile from the Web Store, then run headless with that profile**: not verified. Completing a Web Store install needs a native confirmation dialog, which could not be clicked in this environment. rankcheck does not depend on this route. The CDP load runs on every launch and takes well under a second.
- **`chrome-headless-shell`** (old headless): not a full browser, and its extension support is not documented. Not used.

## Reproducing

The spike scripts were throwaway and are not in this repository. To reproduce, use puppeteer-core with any current Chrome:

```js
const browser = await puppeteer.launch({ executablePath, headless: true, pipe: true,
  enableExtensions: [extDir], userDataDir: freshProfileDir,
  ignoreDefaultArgs: ['--enable-automation'], args: ['--disable-blink-features=AutomationControlled'] });
```

Then open a local page that the extension's content script matches, and look for its injected elements.
