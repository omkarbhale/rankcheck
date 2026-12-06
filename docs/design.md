# rankcheck design

Status: design, ready for implementation. Last revised 2026-12-05.

rankcheck fills in the "ranking" column of a keyword sheet. For each row it searches the keyword on Google, the way the friend does by hand today. It finds where the row's domain appears on the first two result pages, writes the rank and a screenshot as proof into a copy of the workbook, and asks the person for help only when Google shows a captcha. It runs headless on the friend's Windows PC, in the Google Chrome already installed there, and needs no admin rights and no paid services.

Supporting documents:

- [config.md](config.md): the configuration file and every setting, with defaults.
- [interfaces.md](interfaces.md): the shared types and module contracts the work packages build against.
- [work-packages.md](work-packages.md): the implementation plan, in packages that can be handed to workers as they are.
- [evidence/headless-extensions.md](evidence/headless-extensions.md): how extensions load in headless Chrome 158, with test results.
- [evidence/rank-extension.md](evidence/rank-extension.md): which extension the friend uses, how it numbers results, and what live results pages show.

## Contents

1. [Goals and non-goals](#goals-and-non-goals)
2. [Prior art](#prior-art)
3. [Architecture overview](#architecture-overview)
4. [Stack and packaging](#stack-and-packaging)
5. [The rank-number extension and how rank is counted](#the-rank-number-extension-and-how-rank-is-counted)
6. [Search procedure for one row](#search-procedure-for-one-row)
7. [Anti-flagging behaviour](#anti-flagging-behaviour)
8. [Captcha and attention hand-off](#captcha-and-attention-hand-off)
9. [The single-window UI](#the-single-window-ui)
10. [Output, screenshots and resumable runs](#output-screenshots-and-resumable-runs)
11. [Metrics](#metrics)
12. [Configuration](#configuration)
13. [Risks and open questions](#risks-and-open-questions)
14. [Implementation plan](#implementation-plan)

## Goals and non-goals

Goals:

- Load the friend's `.xlsx`. Each row holds a keyword, a URL and a ranking cell. The URL matters only for its domain, and all rows probably share one domain.
- For each keyword, load Google page 1, and page 2 only if needed. Record the rank shown by the friend's rank-number extension and save a screenshot in which those numbers are visible.
- Write a filled **copy** of the workbook, never the original. Add columns for status, page, position, displayed URL, check time and screenshot path.
- Hand any captcha to the person inside the one application window, then carry on.
- Avoid repeating the earlier incident. A previous script clicked every recorded link, and Google then silently dropped the domain from all results seen from that network. So rankcheck never opens results, paces itself like a person, and stops itself when captchas recur.
- Make every wait, pace and limit configurable, and record metrics so those settings can be tuned.
- About 800 keywords per sheet. Windows, user-space install, the installed Chrome.

Non-goals:

- Solving captchas automatically. No solver is built, and no paid solving service is used (see [Prior art](#prior-art) for Buster).
- Rank tracking over time, multiple search engines, mobile results, or ranks beyond 20.
- Defeating bot detection in general. rankcheck stays a slow, honest, single-person client. It removes only the two obvious "I am headless" signals that a normal Chrome window would not send (see [Anti-flagging behaviour](#anti-flagging-behaviour)).

## Prior art

| Project | What it is | Reuse, borrow or avoid |
|---|---|---|
| [SerpBear](https://github.com/towfiqi/serpbear) (MIT) | Self-hosted Google rank tracker (Next.js + SQLite). Fetches results through third-party scraping APIs or user-supplied proxies. | **Borrow** the data model (domain, keywords, position, "not in top N") and the idea of keeping result parsing behind one interface per source. **Avoid** the fetching approach, which depends on paid or third-party scraping APIs. A hosted server app is also more than one person needs. |
| [Serposcope](https://github.com/serphacker/serposcope) (archived) | Desktop or server rank checker in Java that scrapes Google directly, with proxy support and captcha breaking through external paid services. | **Borrow** the operator-facing knobs: a random pause range between searches, per-run captcha counts. **Avoid**: archived, Java, paid captcha services, and Google parsing that has long gone stale. |
| [se-scraper](https://github.com/NikolaiT/se-scraper) and [GoogleScraper](https://github.com/NikolaiT/GoogleScraper) | Puppeteer- and Selenium-based multi-engine scrapers. The author [discontinued GoogleScraper](https://incolumitas.com/2018/12/24/discontinuation-googlescraper/) and later replaced se-scraper too. | **Avoid**. A warning sign: hard-coded Google selectors rot. rankcheck keeps its one selector configurable, checks the layout on every page, and tests against saved fixtures. |
| [googlesearch-python](https://github.com/Nv7-GitHub/googlesearch) and similar HTTP-only scrapers | Plain HTTP requests to `/search`, parsing the HTML. | **Avoid**. No JavaScript means no extension, no real page and no screenshot. It also looks far less like a browser, so it gets blocked sooner. |
| [Browserless hybrid automation](https://docs.browserless.io/baas/hybrid-automation) | Hosted service: pause a Puppeteer script, give a person a live URL to the same browser (including captchas), then resume. Their blog shows the underlying `Page.startScreencast` loop. | **Borrow the pattern**: pause, live view with forwarded input, human solves, resume. The hosted service is paid and remote. rankcheck does the same thing locally over CDP. |
| [Cloudflare Browser Rendering: human in the loop](https://developers.cloudflare.com/browser-run/features/human-in-the-loop) | Same pattern as Browserless, hosted. | Pattern confirmation only. |
| [Chrome DevTools frontend](https://github.com/ChromeDevTools/devtools-frontend), screencast view | Remote inspection of a page (as in `chrome://inspect`) shows a live screencast of the remote page and forwards mouse and keyboard input to it, over the same CDP calls. | **Borrow** the event mapping: screencast frame metadata to page coordinates, and mouse, wheel and key events to `Input.dispatch*`. It is the reference implementation of what rankcheck's hand-off view does. |
| [Steel Browser](https://github.com/steel-dev/steel-browser) (Apache-2.0) | Self-hosted browser API for agents, with a live session viewer. | **Avoid** as a dependency: a Docker or server stack, too heavy for one Windows user. It confirms the live-viewer approach. |
| noVNC, neko and similar remote desktops | Stream a whole headed browser on a virtual display. | **Avoid**: they need a headed browser and a virtual display (Linux-centric). CDP screencast streams only the page, which is all a captcha needs. |
| [puppeteer-extra-plugin-stealth](https://github.com/berstend/puppeteer-extra) | A set of fingerprint evasions. | **Avoid**. Broad evasion is not the goal, and every evasion is another thing that can look odd. rankcheck applies only two observed fixes: the `HeadlessChrome` user agent and `navigator.webdriver`. |
| puppeteer-extra-plugin-recaptcha, 2captcha, CapSolver and other solver services | Paid human or machine solving. | **Avoid**: paid, and they send captcha tokens through third parties. |
| [Buster](https://github.com/dessant/buster) | Free browser extension that solves the reCAPTCHA *audio* challenge with a speech-recognition service. | **Not used by default.** It is "something that exists" and costs nothing. But it sends audio to a third-party speech service, and its own [store listing](https://chromewebstore.google.com/detail/buster-captcha-solver-for/mpbjkejclgfgadiemmefgebjfooflfhl) warns that solving more than a couple of challenges a day may lead to a temporary block. That is the opposite of the "do not get the network flagged" goal. The design can still load it through `extension.extra_paths` if the owner decides to try it: the person clicks Buster's button inside the hand-off view. |
| [Puppeteer](https://pptr.dev/) (`puppeteer-core`, Apache-2.0) | The Chrome team's CDP library. | **Reuse.** It provides pipe transport on Windows, `enableExtensions` (the CDP route that works on Chrome 158, see [evidence](evidence/headless-extensions.md)), screencast, input, screenshots and service-worker access for seeding the extension. |
| [exceljs](https://github.com/exceljs/exceljs) (MIT) | Read and write `.xlsx` with cell styles. | **Reuse** for workbook I/O. Limitation: it drops charts and pivot tables on rewrite. That is acceptable because the output is a copy and the original is untouched, and rankcheck warns when the input contains them. |

Facts about Google that shape the design:

- Google [ended continuous scroll in June 2024](https://searchengineland.com/google-dropping-continuous-scroll-in-search-results-443529), so desktop results are paginated again. Page 2 is a separate request.
- Google [stopped honouring `&num=100` in September 2025](https://www.searchenginejournal.com/google-modifies-search-results-parameter-affecting-seo-tools/556080/), so two pages always cost two requests.
- Google Search [prefetches the top two results through speculation rules](https://developer.chrome.com/blog/search-speculation-rules) in Chrome. rankcheck turns preloading off in its profile (see [Anti-flagging behaviour](#anti-flagging-behaviour)).
- Result links are now opaque `/goto?url=…` redirects, so the destination address is not in the page (observed 2026-12-05, see [evidence](evidence/rank-extension.md#result-links-no-longer-carry-the-destination-url)).

## Architecture overview

```
 ┌──────────────── rankcheck window (installed Chrome, --app mode, own small profile) ─────────────────┐
 │  Load sheet · Start/Pause/Resume · progress table · captcha panel (live view) · metrics · settings  │
 └───────────────▲─────────────────────────────── HTTP + one WebSocket on 127.0.0.1 ──────────────────┘
                 │
 ┌───────────────┴──────────────────────── rankcheck app (Node.js, one process) ─────────────────────┐
 │ server ── run engine ──► policy (pacing, breaks, backoff, stop rules)                              │
 │              │   │                                                                                 │
 │              │   └──► worker(s) ──► browser session ──CDP over pipe──► headless installed Chrome   │
 │              │                │        (dedicated profile, rank extension loaded via CDP)          │
 │              │                └──► SERP analysis (page script: detect, count, match, overlay)      │
 │              ├──► journal.jsonl (source of truth) ──► workbook writer ──► <stem>.ranked.xlsx       │
 │              └──► metrics (derived from the journal)  hand-off bridge (screencast ⇄ input)         │
 └────────────────────────────────────────────────────────────────────────────────────────────────────┘
```

There is one Node.js process. It starts two Chrome instances, both from the installed Chrome binary:

1. **The worker browser.** Headless, on a dedicated persistent profile, controlled over `--remote-debugging-pipe`, with the rank extension loaded through CDP. It only ever loads Google results pages.
2. **The UI window.** A normal visible Chrome window in `--app=` mode (no tabs or address bar), on its own small profile, pointed at the local server. It is the single window the friend sees and uses. rankcheck also holds a pipe to it, but only to bring it to the front when a captcha needs attention.

All results are first appended to `journal.jsonl` in the run folder. The output workbook and the metrics are both derived from that journal, so a crash, a closed window or an Excel lock never loses a finished row.

## Stack and packaging

### Choice: Node.js 24 LTS + TypeScript + puppeteer-core, shipped as a portable zip

| Option | Verdict | Why |
|---|---|---|
| **Node.js + puppeteer-core** | **Chosen** | puppeteer-core is maintained alongside Chrome. It already implements what rankcheck depends on: pipe transport on Windows, `enableExtensions` (`Extensions.loadUnpacked`), service-worker evaluation to seed the extension, screencast and input. One language serves the engine, the local server and the UI scripts. Dependencies are pure JavaScript (puppeteer-core, exceljs, ws, smol-toml), so there are no native modules to compile for Windows. Node's official `node.exe` is signed and runs from any folder without installation. |
| Python + Playwright or raw CDP | Rejected | Workable. But Playwright launches with `--disable-extensions` and has no first-class API for loading an extension into branded Chrome, so it would need a raw CDP session and arg surgery. Packaging needs either an embedded Python plus pip-installed packages, or PyInstaller, whose one-file executables are often flagged by corporate antivirus. |
| Go + chromedp or rod | Rejected | One static exe is attractive. But `Extensions.loadUnpacked` is only available over the **pipe** transport, and these libraries are built around the WebSocket transport. On Windows, Go's `os/exec` cannot hand Chrome extra file descriptors (`ExtraFiles` is unsupported there), so the pipe transport would have to be built and maintained by hand. |
| Electron | Rejected | Ships its own Chromium (150 MB+) instead of using the installed Chrome, and it is not Google Chrome as the friend uses it. |
| Chrome for Testing instead of installed Chrome | Fallback only | A user-space zip that needs no admin rights, but it does not auto-update and the brief asks for the installed Chrome. Set `chrome.path` to a Chrome for Testing `chrome.exe` if a company policy blocks remote debugging in the installed Chrome (see [Risks](#risks-and-open-questions)). |

TypeScript is written in the erasable subset, so Node 24 runs the `.ts` sources directly in development and tests (`node --test`). Release builds are bundled into one `.mjs` with esbuild. The UI is plain HTML, CSS and JavaScript modules with no framework and no build step.

### What the friend downloads and runs

One zip, `rankcheck-<version>-win-x64.zip`, roughly 35 to 40 MB:

```
rankcheck\
  Start rankcheck.cmd          ← double-click this
  README.txt                   ← one page: unblock the zip, double-click, first-time setup
  runtime\node.exe             ← official Node.js 24 LTS win-x64 binary (signed by the OpenJS Foundation)
  app\rankcheck.mjs            ← bundled application
  app\ui\…                     ← static UI files
```

`Start rankcheck.cmd` does one thing: `start "rankcheck" /min "%~dp0runtime\node.exe" "%~dp0app\rankcheck.mjs"`. The Node console stays minimised in the taskbar and shows logs if needed. The app finds the installed Chrome and opens the rankcheck window. If rankcheck is already running (a lock file under `%LOCALAPPDATA%\rankcheck\` records its port), the second double-click just brings the existing window forward.

First-time steps, all in the README and in the setup screen:

1. Before extracting, right-click the downloaded zip → Properties → **Unblock**. This stops Windows from showing a security warning for the `.cmd` file downloaded from the internet.
2. Extract anywhere you can write, for example `Documents\rankcheck`.
3. Double-click **Start rankcheck**.
4. The **Setup check** screen runs once (see [The single-window UI](#the-single-window-ui)). It finds Chrome, copies the rank extension from the friend's own Chrome, and lets them accept Google's consent page in the live view if one appears.

Nothing is installed or registered, and nothing needs admin rights. Upgrading means extracting a new zip. Settings and profiles survive because they live in `%LOCALAPPDATA%\rankcheck\`:

```
%LOCALAPPDATA%\rankcheck\
  config.toml                  settings (created with defaults on first run)
  worker-profile\              dedicated Chrome profile for searching (persistent, never signed in)
  ui-profile\                  small profile for the app window
  extensions\google-rank-checker\   copy of the friend's rank extension
  history.csv                  one line per run session, for tuning (see Metrics)
  logs\
  rankcheck.lock
```

Chrome discovery order: `chrome.path` from the config; `%ProgramFiles%\Google\Chrome\Application\chrome.exe`; `%ProgramFiles(x86)%\…`; `%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe` (per-user install); the `App Paths\chrome.exe` registry keys under HKCU and HKLM (read with `reg query`). If none is found, the setup screen says so and offers the setting.

A single signed `.exe` (Node single-executable application) was considered and deferred. An unsigned injected `node.exe` is more likely to be stopped by SmartScreen or company antivirus than the signed stock `node.exe` started from a `.cmd`.

## The rank-number extension and how rank is counted

### Which extension

The friend's extension is almost certainly **[Google rank checker](https://chromewebstore.google.com/detail/google-rank-checker/ehgbmeaekkaeajmapeefcolejlaamdip) 0.8.1** by Vahid Naderi (ID `ehgbmeaekkaeajmapeefcolejlaamdip`, source at [VahidNaderi/googlerankchecker](https://github.com/VahidNaderi/googlerankchecker)). Of the five Web Store listings with that name, it is the only one that draws a number beside each result. The other four are listed in [evidence/rank-extension.md](evidence/rank-extension.md#identification). The friend confirms the ID during setup (WP13).

### Loading it headless (hard requirement)

Every screenshot must show the extension's numbers. On current branded Chrome, the one route that works headless is the CDP command `Extensions.loadUnpacked` over a pipe connection to a Chrome started with `--enable-unsafe-extension-debugging`. `--load-extension` is ignored on Chrome 158, even with the feature-flag workaround. The full test matrix is in [evidence/headless-extensions.md](evidence/headless-extensions.md). rankcheck therefore:

1. **Keeps an unpacked copy** of the extension in `%LOCALAPPDATA%\rankcheck\extensions\google-rank-checker\`. The setup screen fills it in one of three ways, in this order:
   - **Copy from the friend's own Chrome.** Look in `%LOCALAPPDATA%\Google\Chrome\User Data\<each profile>\Extensions\ehgbmeaekkaeajmapeefcolejlaamdip\<newest version>\`. This only reads that folder, and it skips the `_metadata\` subfolder. The friend's own browser and profile are never modified or started.
   - **Download** the same package from the Chrome Web Store update endpoint (`clients2.google.com/service/update2/crx?…&x=id%3D<id>%26uc`), after the person clicks a button. Strip the CRX3 header, unzip, and skip `_metadata\`.
   - **Choose a folder**, for another or newer extension.
   The configured `extension.path` overrides all three.
2. **Loads it on every launch**: `puppeteer.launch({ pipe: true, enableExtensions: [path], … })`. The load does not persist in the profile, as tested, so it is repeated on every launch. It takes well under a second.
3. **Seeds its settings.** The extension draws nothing until a site is in its list. After launch, rankcheck waits for the extension's service worker and runs `chrome.storage.sync.set({ mysites: [{hostname, origin}], 'counter-enabled': true, 'highlighting-enabled': true })` in it. `hostname` is the row's domain with `www.` removed, exactly as the extension's own options page would store it. If the domain changes between rows, the list is re-seeded before the next search.
4. **Verifies it is working** on the first results page of each session, and as part of the preflight check. Preflight opens `https://<google.domain>/search?q=rankcheck-preflight`, but the worker tab answers that request itself from a built-in fixture page with `SC7lYd` markup (CDP `Fetch.fulfillRequest`), so no request reaches Google. The URL is a real Google URL because the extension's content script only runs on Google hosts. Numbered items must carry `data-rank` and the `serp-rank` class. If they do not, see "When the extension is missing" below.

   The extension numbers only after the page's DOM changes following its start, through its MutationObserver ([evidence](evidence/rank-extension.md#how-the-extension-numbers-results-from-its-source)). Live Google pages always change after load. As a safety net, if the numbers have not appeared within `extension.wait_ms`, rankcheck appends and removes one empty, hidden element in the page. That triggers the observer without changing anything visible or sending a request, and rankcheck then waits once more.
5. **Never opens the extension's popup.** The popup sends its own background search to Google with `num=100`, an extra automated query (see [evidence](evidence/rank-extension.md#how-the-extension-numbers-results-from-its-source)).

### Counting rules

These rules are taken from the extension's source and checked on three live results pages ([evidence](evidence/rank-extension.md)). rankcheck's built-in counter applies the same rules.

| Rule | Behaviour | How it was established |
|---|---|---|
| What gets a number | Every `div[jscontroller="SC7lYd"]` on the page, in document order | Extension source |
| Number on a page | `start + 1, start + 2, …`, where `start` is the URL's `start` parameter (0 on page 1, 10 on page 2) | Extension source; the real extension numbered an offline fixture at `start=10` as 11, 12, 13 |
| Page 2 | Starts at **11**, even if page 1 numbered only 7 to 9 items, so numbers can be skipped | Extension source and offline fixture (not yet seen on a live page 2) |
| Standard web results | Numbered | Live, 3 of 3 pages |
| Sitelinks and chips under a result | Part of that result; not numbered separately | Live (`wikipedia`, `car insurance quotes`) |
| Several results from one site, subdomains | Each result numbered separately; subdomains count as the site (see matching) | Live (`wikipedia`: 1, 2, 4, 7) |
| People also ask | Not numbered | Live, 2 pages |
| AI Overview and its source cards | Not numbered | Live, 3 pages |
| Video results, short-video carousels, Images, discussions carousels, "People also search for", unit converter | Not numbered | Live |
| Ads (top and bottom) | **Assumed not numbered.** Different markup (`[data-text-ad]`). None appeared in the three live checks. | **Unverified**: check in WP13 |
| Map pack (local results) | **Assumed not numbered** | **Unverified**: not shown with an unknown location |
| Featured snippet | Numbered only if it carries `SC7lYd` | **Unverified** |

**Matching the row's domain.** For each numbered item, rankcheck reads the host shown in its `<cite>` and compares it with the row's domain. The domain is the host of the row's URL, lower-cased with `www.` removed. A result matches when its host equals the domain or ends with `"." + domain`, so subdomains match, as the brief's "only the domain needs to match" asks. The rank is that of the **first** matching item.

The extension's own highlight uses a looser rule: the hostname appears anywhere in the result's text. rankcheck records the extension's first highlighted rank too and flags a disagreement in the Notes column. `match.mode = "extension-text"` reproduces the extension's rule exactly if the owner prefers it.

### Reading the rank

After a results page settles, one page script (WP5) returns, for every numbered item:

- its index
- the built-in number (`start + index + 1`)
- the extension's `data-rank`, if present
- whether the extension highlighted it
- the displayed URL (`<cite>` text) and title (`h3`)
- the host

The row's rank comes from the extension's `data-rank` when the extension is active. Otherwise it comes from the built-in number. Both are stored. Because both apply the same rule, a disagreement means the extension has changed, and it is flagged on the row and in the metrics.

### When the extension is missing (built-in fallback)

The built-in counter is the same algorithm. Its selector `serp.result_selector` and start rule are configurable in case Google renames `SC7lYd`. With `extension.required = true` (the default, because numbers in screenshots are a hard requirement), a run does not start unless the preflight check sees the extension numbering results. If the extension stops numbering mid-run, the run pauses with a clear message.

With `extension.required = false`, rankcheck uses the built-in counter. Before each screenshot it draws its own numbers in the same position, styled differently and labelled "numbers by rankcheck, extension not loaded", so screenshots still show ranks and nobody mistakes them for the extension's.

### Layout-change guard

If a results page has at least three result titles (`#rso a h3`) but zero items matching the selector, Google's markup has changed. The extension is then equally blind, and the friend's manual process would be too. The row is marked `FAILED (layout-changed)`, the run pauses, and the UI asks for an update or a new `serp.result_selector`. This prevents a silent run of false "not in top 20" results.

## Search procedure for one row

```
row ─► validate (keyword present, domain parsable) ── invalid ─► SKIPPED
   └─► wait for a search slot (policy) ─► load page 1 ─► classify page
          results ─► analyse ─► match? ── yes ─► screenshot p1 ─► FOUND (page 1)
                                 └─ no ─► wait for page-2 slot ─► open page 2 ─► classify ─► analyse
                                                    match? ── yes ─► screenshot p2 ─► FOUND (page 2)
                                                    └─ no ─► screenshots p1+p2 ─► NOT_IN_TOP_20
          captcha / consent ─► hand-off (pauses everything) ─► solved ─► continue with the resulting page
          hard block / layout change / repeated errors ─► FAILED (reason) and policy decides pause/stop
```

- **Page 1 URL:** `https://www.google.<tld>/search?q=<keyword>&hl=<hl>&gl=<gl>`, plus any `google.extra_params`. This is the same request a person makes by typing in Chrome's address bar. Domain, `hl` and `gl` should match what the friend sees today, because ranks vary by country and language.
- **Page 2:** take the `href` of Google's own **Next** link (`#pnnext`), which carries Google's session tokens, and navigate to it with page 1 as the referrer. This is the request a click on "Next" would make, without a synthetic click. If the link is missing, use page 1's URL with `start=10`. Never page 3.
- **Settling:** wait for `load`, then for the network to go quiet (maximum `serp.settle_ms`). Then wait until the numbered items carry `data-rank` (maximum `extension.wait_ms`), so the screenshot shows numbers.
- **Corrected queries:** if Google shows "Showing results for …" (an auto-corrected query), rankcheck ranks what is shown, as the friend would. It notes the correction in the row.

## Anti-flagging behaviour

The earlier incident was caused by **clicking results**. Google treated it as manipulation, and the response was silent: the domain vanished from that network's results without any visible block. rankcheck's rules, in order of importance:

1. **Never click, open or prefetch a result.** The worker sends no input events to results pages; only the person does, during the captcha hand-off. Its own navigations are restricted to an allowlist: Google results pages, and Google's consent and `/sorry/` pages. Anything else is a bug and aborts the row. In addition, the worker browser blocks these requests at the network layer (CDP `Fetch` on the browser target; `Network.setBlockedURLs` was found not to stop navigations):
   - the row's domain and its subdomains
   - Google's click redirectors `/goto?*` and `/url?*`
   So even a stray click in the live view cannot reach the site or register as a result click.
2. **Turn preloading off in the dedicated profile.** Chrome's "Preload pages" setting is set to *no preloading* (profile preference `net.network_prediction_options = 2`), so Chrome does not prefetch the top results Google suggests ([speculation rules](https://developer.chrome.com/blog/search-speculation-rules)). Preflight reads the preference back.
3. **Page 2 only when needed**, and never page 3. With about 800 rows, expect roughly 1.3 to 1.8 page loads per row, depending on how often the domain is on page 1.
4. **Human-like pacing with jitter.** All workers share one global gap between results-page loads: uniform in `[pacing.min_gap_s, pacing.max_gap_s]`, default 12 to 30 s. The gap before page 2 of the same keyword is shorter, 4 to 10 s, like a person clicking "Next". Every `pacing.break_every_min`–`break_every_max` searches (default 40 to 80) a break of 2 to 6 minutes is taken. Optional limits are a cap per session (`pacing.max_searches_per_session`) and an allowed time window (`pacing.active_hours`, for example `08:30-18:30`).
5. **Parallelism off by default.** `concurrency.tabs = 1`. Extra tabs share the same profile, cookies and IP, and the global gap still applies. More tabs only overlap page loads and screenshots, at a small cost in realism. Allowed range is 1 to 4.
6. **Captcha backoff and stop rules** (all configurable):
   - After a solved captcha: cool down for 60 to 180 s, then multiply the gaps by `captcha.backoff_factor` (1.5) for the next `captcha.backoff_searches` (30) searches.
   - **Captcha storm:** 2 captchas within 15 searches, or 3 within 60 minutes. The run **stops** and refuses to resume for `captcha.storm_cooldown_min` (60 minutes), with a message saying why.
   - **Hard block:** a `/sorry/` page without a solvable captcha, or HTTP 429. The run stops immediately with a 6-hour cooldown.
   - **Captcha not solved** within `captcha.solve_timeout_s` (15 minutes): the run stays paused, and the UI keeps the panel and notification up. Nothing proceeds in the background.
7. **Canary for silent filtering.** The previous incident was *silent*, so rankcheck watches for it. `canary.keyword`, typically the brand name, is expected to show the domain within `canary.max_rank` (default 3). It is checked at the start of every session and every `canary.every_rows` rows (100). Two consecutive misses stop the run with "the domain may be filtered for this network". A softer watchdog warns, without stopping, when the found rate over the last 50 rows falls below half the rate of the previous run of the same sheet.
8. **A dedicated, persistent, never-signed-in profile.** `%LOCALAPPDATA%\rankcheck\worker-profile`. It keeps Google's cookies between runs (consent, preferences, the captcha exemption cookie), so rankcheck looks like the same returning browser instead of a fresh one each time. It is never the friend's own profile. Chrome 136+ refuses remote debugging on the default profile anyway. It is never signed in, so searches are not tied to a Google account. It is never cleared automatically. The setup screen has a "Reset search profile" button for emergencies.
9. **Minimal headless hygiene.**
   - Replace `HeadlessChrome` with `Chrome` in the user agent, which fixes both the request header and `navigator.userAgent`.
   - Launch with `--disable-blink-features=AutomationControlled` and without Puppeteer's `--enable-automation`, which makes `navigator.webdriver` false.
   - Use a common desktop viewport (1366×900), the Windows locale, and focus emulation.
   The user-agent, `navigator.webdriver` and focus behaviour are recorded in the [evidence](evidence/headless-extensions.md). Nothing else is spoofed.
10. **Shared office IP.** If the friend runs this at work, every colleague's Google searches share the same public IP. A captcha storm there inconveniences everyone, which is another reason the defaults are conservative and storms stop the run instead of pushing on.

Estimated duration for 800 keywords at the defaults:

- 800 page-1 loads at about 25 s each: a 21 s average gap plus about 4 s to load and screenshot.
- 400 to 600 page-2 loads at about 11 s each.
- Breaks averaging 4 minutes every 60 loads.

The total is about **8 to 10 hours**, which the UI shows before the run starts. That is still faster than the friend's manual process, it runs unattended apart from captchas, and it resumes across days. Halving the gaps roughly halves the time, at a captcha risk that the metrics will show.

## Captcha and attention hand-off

**Detection** happens after every navigation, through the SERP analysis page script:

| Kind | Signal | Handling |
|---|---|---|
| captcha | URL path starts with `/sorry/` **and** `#captcha-form` or a reCAPTCHA iframe is present | hand-off |
| consent | Redirect to `consent.google.*`, or the in-page "Before you continue" dialog | hand-off (usually once per profile) |
| hard block | `/sorry/` without a captcha form, or HTTP 429 | stop the run (see stop rules) |
| unknown page | Not a results page and none of the above | screenshot, `FAILED (unexpected-page)`; two in a row pause the run |

**Flow:**

1. The worker asks the run engine for a person, and the engine pauses all workers. A captcha is per IP, so the other tabs must not keep searching. Workers in the middle of a page finish it, but no new search slot is granted.
2. The UI switches to the **Attention** panel. It plays a sound, flashes the window title, and posts a desktop notification (Notification API, permission asked once during setup). The app also asks the UI window to come forward, over its pipe (`Browser.setWindowBounds` to normal, then `Page.bringToFront`). Windows may only flash the taskbar button, which is enough.
3. **Live view.** The server attaches to the worker tab and calls `Page.startScreencast({format: 'jpeg', quality: 70, maxWidth: 1366, maxHeight: 900})`. Frames go over the WebSocket to a `<canvas>` in the panel. Each frame is acknowledged (`Page.screencastFrameAck`) only after the UI has drawn it, so a slow UI slows the stream instead of building a queue.
4. **Input.** Mouse moves, presses, releases and wheel events on the canvas are mapped to page coordinates using the frame metadata (`deviceWidth`, `offsetTop`, `pageScaleFactor`, scroll offsets) and sent as `Input.dispatchMouseEvent`. Keys are sent as `Input.dispatchKeyEvent`, and typed text as `Input.insertText`. Clicks reach the reCAPTCHA widget's cross-site iframe; this was [verified on Chrome 158](evidence/headless-extensions.md#evidence-for-the-captcha-hand-off). The same view handles the consent page.
5. **Done detection.** When the tab navigates back to a normal results page, the attention is resolved. The engine records the solve time and the screencast stops. The page Google returns *is* the results page for that search, so the row continues from there with no extra request. The policy cooldown and backoff then apply.
6. **Buttons in the panel:** "Reload captcha" (re-navigates to the `/sorry/` URL), "Stop run", and "Open in a visible window".

**Fallback, "Open in a visible window":** if the live view misbehaves, rankcheck closes the headless worker browser and reopens the **same profile** headed at the captcha URL. After the person solves it there, the run continues by closing that window and relaunching headless. This is the only case in which a second window appears, and only on request.

## The single-window UI

A single-page app served from `127.0.0.1` on a random port, shown in the `--app` Chrome window. It binds only to loopback. A random session token is passed in the URL fragment and required on every API and WebSocket call, and the `Host` header is checked. Other local pages and DNS-rebinding attacks therefore cannot drive it.

The token is in the window's address only. The console never prints the port as an address, because `127.0.0.1:<port>` pasted into an ordinary tab has no token and cannot do anything. If it is opened anyway, or with a token from an earlier start, the page shows no screens and no controls, only how to get back: double-click "Start rankcheck" again, which brings the existing window forward (see [issue 16](https://github.com/omkarbhale/rankcheck/issues/16)).

Screens (tabs along the top; the Attention panel overlays everything):

```
┌ rankcheck ───────────────────────────────────────────────────────────────────────────────┐
│ [Run] [Metrics] [Settings] [Setup check]                          ● Running · next in 17s │
├───────────────────────────────────────────────────────────────────────────────────────────┤
│ keywords-dec.xlsx · Sheet1 · 812 rows · domain example.com          [Pause] [Stop] [Open folder] │
│ ███████████████████░░░░░░░░░░░░░░░  341 / 812 · found 268 · not in top 20 61 · failed 2 · ETA 5h40 │
│ ┌────┬──────────────────────────┬──────┬──────┬────────────────┬──────────┬─────────┐   │
│ │Row │ Keyword                  │ Rank │ Page │ Status         │ Checked  │ Proof   │   │
│ │ 342│ best running shoes men   │  …   │      │ searching p2   │          │         │   │
│ │ 341│ trail running shoes      │  14  │  2   │ FOUND          │ 14:03:12 │ [view]  │   │
│ │ 340│ running shoes for flat … │ >20  │      │ NOT_IN_TOP_20  │ 14:02:31 │ [view]  │   │
│ └────┴──────────────────────────┴──────┴──────┴────────────────┴──────────┴─────────┘   │
│ log: 14:03:12 row 341 found at 14 (page 2) · 14:02:55 break 3m12s after 58 searches …    │
└───────────────────────────────────────────────────────────────────────────────────────────┘
```

- **Load sheet.** Drag the workbook onto the window, or pick it with the file input. Its bytes are uploaded to the local server, which keeps a copy in the run folder, so the original file is never opened for writing. rankcheck lists the sheets and **detects columns** from the header row: case-insensitive matches for keyword/query, url/link/page and rank/ranking/position, with letters as a fallback. It shows a preview of the first rows for confirmation, plus the row count, the distinct domains and the duration estimate. If an earlier run of the same workbook exists, identified by its SHA-256, the screen offers **Resume** (the default) or **New run**.
- **Start, Pause, Resume, Stop.**
  - Pause lets the page in progress finish, then waits.
  - Stop does the same, closes the worker browser and saves.
  - Resume is refused, with the reason, while a policy cooldown is in force, and the time it lifts is shown.
  - "Retry failed rows" re-queues `FAILED` rows.
  - Closing the window does not stop a run. Double-clicking "Start rankcheck" again reopens it. A Quit button stops everything.
- **Live progress.** A state banner shows one of: Running, next search in N s / Paused by you / Waiting for you (captcha) / Break until 14:32 / Cooling down until 15:10 / Stopped: captcha storm / Finished. Under it are the progress bar with counts and ETA, a virtualised row table filterable by status, and a short log. Clicking a row's [view] opens its screenshot in an in-app viewer.
- **Attention panel.** The live view described in [Captcha and attention hand-off](#captcha-and-attention-hand-off), with a short instruction ("Solve the check below; rankcheck continues by itself") and a timer.
- **Metrics.** See [Metrics](#metrics).
- **Settings.** Every knob from [config.md](config.md), grouped, with its description and default. Pacing, concurrency and captcha rules can be changed during a run and apply from the next search. "Save" writes `config.toml`. Each change is recorded in the journal so metrics can be related to it.
- **Setup check (preflight).** It runs automatically on first start and before each run, and also on demand. It does not touch Google, except to show the consent page when one is pending. Each line is green or red with a fix:
  - Chrome found (path and version)
  - Pipe and CDP connection working
  - Extension copied, loaded and numbering, tested on a built-in fixture results page served at a Google URL by request interception, with no network traffic
  - Screenshot works
  - Preloading off in the worker profile
  - UI notification permission granted
  - Disk space for screenshots
  - Output folder writable

## Output, screenshots and resumable runs

### Run folder

Each run gets one folder, by default next to the other runs in `Documents\rankcheck\` (`output.dir`):

```
Documents\rankcheck\keywords-dec-2026-12-05-0930\
  input\keywords-dec.xlsx            byte copy of the uploaded workbook (the original stays where it was, untouched)
  keywords-dec.ranked.xlsx           the filled copy (rewritten as rows finish)
  screenshots\0042-p1-best-running-shoes.jpg
  journal.jsonl                      append-only event log: the source of truth
  run.json                           input hash, sheet, column mapping, app version, config snapshot
  rankcheck.log
```

### The filled workbook

`<stem>.ranked.xlsx` is the input workbook loaded with exceljs. Only these cells change:

- **Ranking column:** the rank number when found. For not found, the text `output.not_found_value` (default `>20`; set it to whatever the friend writes today). For failed or skipped rows the cell is left as it was. If the sheet has no ranking column, one is added with the header `Ranking`.
- **Added columns**, after the last used column, with header styling copied from the ranking header cell. Names are configurable, and the default prefix is `RC `:

| Column | Content |
|---|---|
| `RC Status` | `FOUND`, `NOT_IN_TOP_20`, `FAILED`, or `SKIPPED` |
| `RC Page` | 1 or 2 (empty unless found) |
| `RC Position on page` | 1-based position among numbered items on that page |
| `RC Result URL` | The URL as Google displays it, for example `https://www.example.com › shoes › trail`. This is a direct `https://` link when the page has one. The full address cannot be read without following Google's redirect, which would be a click. |
| `RC Result title` | The result's title |
| `RC Checked at` | Local date and time of the decisive results page, `yyyy-mm-dd hh:mm:ss` |
| `RC Screenshot` | Relative path to the decisive screenshot, as a clickable hyperlink. A not-found row with two pages lists both, separated by `;`. |
| `RC Rank source` | `extension` or `builtin` |
| `RC Notes` | Failure reason, auto-corrected query, extension and built-in disagreement, extension highlight differs, and similar |

**When the workbook is written:** every `output.save_every_rows` finished rows (10) or `output.save_every_s` seconds (60), and on pause, stop and finish. rankcheck writes a temporary file in the same folder and renames it over the previous one. If Excel holds the file open (Windows reports `EBUSY` or `EPERM`), the banner says "Close keywords-dec.ranked.xlsx in Excel to let rankcheck save". The journal keeps every result, and saving retries every 30 s. If the input contains charts, pivot tables or macros (`.xlsm`), the load screen warns that the filled copy will not keep them, because exceljs cannot write them. The original is untouched either way.

### Screenshots

- **Which pages** (`screenshot.pages`): `decisive` (default) saves the page where the domain was found, or both pages when it was not found. `all` saves every loaded page. `none` saves nothing.
- **Format:** full-page JPEG at quality 70 (`screenshot.format`, `screenshot.quality`). Live pages measured 250 to 300 KB, so 800 rows come to about 300 to 400 MB. The extension's numbers are part of the page, so they appear automatically.
- **Highlight** (`screenshot.highlight`, on by default): a 3 px outline around the matched result, drawn with injected CSS. This changes only the screenshot, sends no network traffic and changes nothing in the results.
- **Proof banner** (`screenshot.banner`, on by default): a strip pinned to the top of the page showing `rankcheck · row 42 · "best running shoes" · google.co.uk hl=en gl=uk · 2026-12-05 09:41:07 · page 1 · found at 4 (extension)`. Each image is then self-describing.
- **File name:** `<row number, zero-padded to 4>-p<page>-<keyword slug>.jpg`. The slug is ASCII-folded, lower case, made of `[a-z0-9-]`, at most 40 characters. If a retry produces the same name, `-a2`, `-a3`… is appended. Unicode keywords keep their row number, so names never collide.

### Resuming without redoing finished rows

- `journal.jsonl` is append-only. Each finished row writes a `row-finished` event, flushed with `fsync` after its screenshot is on disk. A crash at any point therefore loses at most the row in progress.
- A row's identity is (sheet, row number, keyword, domain). On resume, the journal is folded to the latest result per row:
  - `FOUND` and `NOT_IN_TOP_20` rows are **never searched again**.
  - `FAILED` rows are retried only through "Retry failed rows", or automatically at the end of the run up to `retry.max_attempts`.
  - Rows that started but never finished are redone.
- When a workbook is loaded, rankcheck looks for run folders whose `run.json` has the same input SHA-256 and offers to resume the latest one. If the workbook was edited since, the hash differs and rankcheck offers to **carry over** results: rows whose identity is unchanged keep their result, and the rest are queued.
- `input.skip_rows_with_ranking` (default off) also skips rows whose ranking cell already has a value in the input.

## Metrics

Everything is derived from `journal.jsonl`. Every search, page load, captcha, policy action, pause and setting change is an event there, so there is a single source of truth and no second store to keep consistent.

Recorded per run, live and at the end:

| Metric | Why |
|---|---|
| Rows finished, rows per minute (whole run and last 10 minutes) | Throughput |
| Page loads, page loads per minute, page loads per row (page-2 rate) | Load on Google, and how often page 2 was needed |
| **Captchas per search** (per 100 page loads), **captchas per minute** and per hour (rolling), page loads between captchas (last, mean) | The main tuning signals named in the brief |
| Captcha time to solve (median, max) and total time waiting for the person | Human cost |
| Breaks, cooldowns, backoffs, storms, hard blocks (counts and time) | Which policy rules fire |
| Found, not-in-top-20, failed (by reason), skipped | Outcome mix |
| Page load and settle time (p50, p90) | Network and page health |
| Numbered items per page (median), extension and built-in agreement rate, highlight agreement rate | Layout drift and extension health |
| Canary results | Silent-filtering watch |
| Actual gap between searches (mean, p10, p90) against configured | Checks that pacing behaves as configured |
| Active settings and every change (from the journal) | Ties metric changes to setting changes |

**Where:**

- per run in `journal.jsonl`, with derived summaries computed on demand
- across runs in `%LOCALAPPDATA%\rankcheck\history.csv`: one line per run session with start, end, rows, page loads, captchas, captchas per 100, rows per minute, storms, and the key settings (gap range, breaks, tabs, backoff)

That CSV is the tuning table: open it in Excel and compare settings against captcha rates.

**How it is shown** (Metrics tab):

- a row of headline tiles: rows/min, captchas per 100 searches, captchas/hour, page loads per row, found rate, time waiting for the person
- one per-minute bar chart of page loads with captchas marked on it, plus break and cooldown bands
- the agreement and health figures
- the `history.csv` table with its settings columns

The chart is drawn as inline SVG, with no chart library.

## Configuration

`%LOCALAPPDATA%\rankcheck\config.toml` uses TOML, which is plain text with comments and easy to edit by hand. It is created with commented defaults on first run. The UI's Settings screen edits the same values. Because each setting's description lives in the app's config schema, a saved file is regenerated **with** its comments.

Sections:

| Section | Covers |
|---|---|
| `[google]` | domain, language, country, extra parameters |
| `[input]` | sheet and column mapping, header row, skip rules |
| `[output]` | folder, column names, not-found text, save cadence |
| `[match]` | domain matching mode |
| `[extension]` | path, required, waits, extra extensions |
| `[serp]` | selectors and settle time for the built-in counter and detection |
| `[chrome]` | path, profile, window size, extra args |
| `[pacing]` | gaps, page-2 gap, breaks, caps, active hours |
| `[concurrency]` | tabs |
| `[captcha]` | timeout, cooldown, backoff, storm and hard-block rules |
| `[canary]` | keyword, domain, max rank, cadence |
| `[screenshot]` | pages, format, quality, highlight, banner |
| `[retry]` | attempts |
| `[ui]` | port, window, sound and notifications |

Every setting, its type, default and reason is listed in [config.md](config.md). A run snapshots its effective settings into `run.json`.

## Risks and open questions

| Risk or question | Mitigation or plan |
|---|---|
| **Google's terms.** Google's [Terms of Service](https://policies.google.com/terms) and `robots.txt` (which disallows `/search`) do not permit automated querying. | The owner accepts this for personal use. The design keeps volume at a person's pace with a person in the loop, and stops at the first sign of trouble. Nothing here gets around a block. |
| A company Chrome policy (`RemoteDebuggingAllowed`, `DeveloperToolsAvailability`, extension blocklists) blocks CDP or unpacked extensions on the work PC | Preflight detects it and names the policy where Chrome reports one. The fallback is a user-space Chrome for Testing (`chrome.path`), if policy allows it. If neither works, rankcheck cannot run on that machine, which is better known on day one. |
| Company application control (for example AppLocker) blocks executables in user folders | The signed stock `node.exe` from a user folder is the most permissive choice available. If even that is blocked, nothing user-space will run. A per-user Chrome install on the machine suggests it is allowed. |
| Google renames `SC7lYd` or changes its markup | Layout-change guard pauses the run. The selector is configurable. The extension breaks at the same moment, so the friend's manual method would too. |
| The friend's extension is not `ehgbmeae…` | Confirmed in setup (WP13). The extension path is configurable. The counting rules table is rechecked with fixtures. |
| Ads, map pack and featured snippet numbering is unverified | Checked on the friend's machine with saved pages (WP13) before the first real run. |
| `Extensions.loadUnpacked` changes or is restricted in a future Chrome | Preflight catches it before a run starts. Chrome for Testing has the same CDP command and the `--load-extension` feature switch as fallbacks. Puppeteer tracks the change. |
| Captcha frequency at the defaults is unknown for the friend's network | Conservative defaults, storm stop, metrics and history to tune with real data after the first runs. |
| Live view input differs from a real mouse (no hover path, synthetic events) and reCAPTCHA scores it lower | The image challenge still works with clicks. The visible-window fallback exists. Measure the solve success rate in metrics. |
| Exact destination URL is not available | Recorded as displayed. Stated in the column header note and README. |

## Implementation plan

The work is split into 15 packages in [work-packages.md](work-packages.md). Each package lists its scope, the interfaces it owns and consumes (from [interfaces.md](interfaces.md)), its files and its acceptance check, so it can be handed to a worker as it stands. In summary:

| # | Package | Depends on |
|---|---|---|
| WP0 | Repository scaffold and shared contracts | none (do first, small) |
| WP1 | Configuration: schema, TOML load and save with comments, validation | WP0 |
| WP2 | Workbook I/O: read, detect columns, write filled copy, atomic save, lock handling | WP0 |
| WP3 | Journal and resume: append, fold, row state, carry-over | WP0 |
| WP4 | Browser session: find Chrome, launch, extension load and seed, network guard, prefs, preflight | WP0 |
| WP5 | SERP analysis page script: classify, count, match, overlay, banner, highlight | WP0 |
| WP6 | Policy: pacing, breaks, backoff, storm and hard-block rules, canary decisions | WP0 |
| WP7 | Run engine: row processor, run controller, pause and resume, hand-off requests | WP0 (uses fakes of WP4–6) |
| WP8 | Hand-off bridge: screencast and input over WebSocket (server and canvas view) | WP0 |
| WP9 | Metrics: derive from journal, `history.csv` | WP0 |
| WP10 | Local server and UI | WP0 |
| WPF | Fake Google server and fixtures for tests | WP0 |
| WP11 | Integration: wire modules, end-to-end tests against the fake Google | WP1–WP10, WPF |
| WP12 | Packaging: esbuild bundle, portable zip, launcher, README, CI on Windows | WP0; finalise after WP11 |
| WP13 | Field calibration on the friend's Windows PC (with a person) | WP11, WP12 |

After WP0, packages WP1 to WP10 and WPF can be built in parallel, because each builds against the contracts and fakes, not against the other packages' code. WP11 joins them. WP13 is the only package that needs the friend and a live Google, at a person's pace.
