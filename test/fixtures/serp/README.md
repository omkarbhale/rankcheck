# SERP fixtures

Owned by WPF. Served by [test/fake-google](../../fake-google/README.md).

These pages are hand-made. They follow the 2026 markup recorded in [the extension evidence](../../../docs/evidence/rank-extension.md): `div[jscontroller="SC7lYd"]` results with `cite`, `h3` and opaque `/goto?url=` links; an AI Overview, People also ask, a short-video carousel and a video result that are not numbered; `#pnnext`; and "Showing results for". All domains are made up or reserved. The consent, `/sorry/`, no-results and layout-change pages are assumptions, not copies of observed pages, and WP13 should replace or confirm them.

## Files

- `*.html`: one page each. Placeholders filled when served: `__QUERY__` (HTML-escaped query), `__QUERY_URL__` (percent-encoded query), `__CONTINUE__` (the address to go back to after consent or a captcha). `renderFixture(name, values)` does the same for a test that does not need the server.
- `expected.json`: for each page, the URL to serve it at, its `kind`, `start`, the numbered items in order (`cite` text, and `directHref` where a result links straight to the site), `resultTitleCount` (`#rso a h3`), `nextPageHref` (absolute) and `correctedQuery`. The values are for the query in `url`. The WPF tests check them against the live DOM, and the SERP analysis tests (WP5) can use them.

Every page appends one hidden element 500 ms after `load`, as live Google keeps changing, because the rank extension numbers only on a DOM change. `static.html` is the deliberate exception. `captcha-frame.html` is the content of the captcha iframe and has no entry in `expected.json`.

## Capturing real pages (WP13)

Do this on the friend's PC, in their normal browser with the rank extension active, by hand and at a person's pace. rankcheck must not do it automatically. Never commit a page before step 3 is done.

1. **Search** as the friend usually does. Wait until the extension's numbers show. Take a screenshot of the whole page as the record of what was numbered.
2. **Save** with Ctrl+S, "Save as type: Web page, complete". Keep the `.html` file and its `_files` folder outside the repository. Note the address bar URL: it gives the query, domain and `start`.
3. **Anonymise** a copy of the `.html` file in a text editor:
   - Note which items carry `data-rank` (write them down for `expected.json`), then remove every `data-rank` attribute and the `serp-rank` and `serptrends-item` classes, so that tests see the extension number the page afresh.
   - Remove **all** `<script>` elements, `<iframe>`s, `<link>` and `<base>` elements, the `<!-- saved from url=… -->` comment, and every reference to the `_files` folder or to a remote address in `src`, `srcset`, `data-src`, `url(…)` and `action`.
   - Remove everything about the person and their place: account name, avatar and email, the location line in the footer, saved or related searches, and map content.
   - Replace tracking values (`data-ved`, `data-hveid`, `ping`, `ei=`, `sei=`, `ved=`, `sca_esv=`, `/goto?url=…` tokens) with short fake ones.
   - Replace the friend's domain with `example.com` and other businesses' names, domains and snippets with made-up ones, keeping subdomains, breadcrumbs and the order of results.
   - Replace the searched words with `__QUERY__` in visible text and `__QUERY_URL__` in the `#pnnext` and `#pnprev` links.
   - Keep the structure: element names, `jscontroller`, `id`, `class` and nesting are what the tests are about. Keep only as much `<style>` as the layout needs.
4. **Add** the late DOM change before `</body>` (copy the `<script>` block at the end of `results-p1.html`).
5. **Check** that nothing personal is left: search the file for the friend's name, domain, town and `http`.
6. **Register** the file: save it here as `captured-<what>.html`, add a scenario in `test/fake-google/scenarios.ts`, and add its entry to `expected.json`, using the numbers from step 3.
7. **Run** `npm test` with `RANKCHECK_TEST_CHROME` and `RANKCHECK_TEST_EXTENSION` set. The extension must number the items you noted.
