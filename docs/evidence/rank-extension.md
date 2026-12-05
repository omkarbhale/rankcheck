# Evidence: the friend's rank-number extension

The owner calls the friend's extension "google rank checker". It shows a rank number beside each Google result link. This page records which Web Store listing that is, how it numbers results, and what was seen on live Google results pages. rankcheck's counting rules are based on this page.

## Identification

Searching the Chrome Web Store for that name gives five listings. Each package was downloaded from the Web Store's update endpoint and its source read.

| Listing | ID | Version read | Draws a number beside each result? |
|---|---|---|---|
| [**Google rank checker**](https://chromewebstore.google.com/detail/google-rank-checker/ehgbmeaekkaeajmapeefcolejlaamdip) by Vahid Naderi | `ehgbmeaekkaeajmapeefcolejlaamdip` | **0.8.1** (Manifest V3) | **Yes.** Its content script runs on 187 Google domains and numbers every result. |
| [Google Rank Checker, Keyword SERP Ranking Extractor](https://chromewebstore.google.com/detail/google-rank-checker-keywo/kpgalhfobkofgfhoiegcfbjclnlghjek) | `kpgalhfobkofgfhoiegcfbjclnlghjek` | 1.8.2 | No. It extracts results for its popup. The content script creates no on-page elements. |
| [Google Rank Checker, Keyword SERP Ranking Tool](https://chromewebstore.google.com/detail/google-rank-checkerkeywor/hcghkofiggmpkedhjkpnpmaimfbbgfdo) | `hcghkofiggmpkedhjkpnpmaimfbbgfdo` | 0.0.3.4 | No. Popup only, with CSV export. It has no content script. |
| [Google Ranking Checker](https://chromewebstore.google.com/detail/google-ranking-checker/ifohjheofaappckipedceiafeghhnjhd) | `ifohjheofaappckipedceiafeghhnjhd` | 2.0.0 | No. It analyses results for its popup, on three Google domains only. The content script creates no on-page elements. |
| [Google Rank Checker](https://chromewebstore.google.com/detail/google-rank-checker/mepdpcloidklfipkecfohhjlkckaillp) (HasData) | `mepdpcloidklfipkecfohhjlkckaillp` | 1.3 | No. It calls the paid HasData API. |

**Choice: "Google rank checker" 0.8.1 (`ehgbmeaekkaeajmapeefcolejlaamdip`).** Three reasons:

1. Its name matches the owner's words exactly, including the lower-case "rank checker".
2. It is the only candidate that draws a number beside each result link, which is the behaviour the captain described.
3. It is widely used: about 20,000 users according to [chrome-stats](https://chrome-stats.com/d/ehgbmeaekkaeajmapeefcolejlaamdip). Its listing was last updated 2024-06-13.

The source is public at [VahidNaderi/googlerankchecker](https://github.com/VahidNaderi/googlerankchecker) (TypeScript). The minified `content.js` in the Web Store package matches `src/content/content.ts` and `src/shared/helpers/serp-helper.ts` on the `master` branch. The latest commit is 2024-06-13. The repository has **no licence file**, so rankcheck must not copy its code. rankcheck reimplements the behaviour described below and loads the friend's own copy of the extension at run time.

**To confirm with the friend (WP13):** open `chrome://extensions` on their machine and check that the extension ID is `ehgbmeaekkaeajmapeefcolejlaamdip`. If it is a different extension, the design still holds: the extension path is configurable, and the built-in counter's selector and start rule are configurable too. The counting rules below would then have to be checked again.

## How the extension numbers results (from its source)

```ts
// serp-helper.ts
readonly Result_Item_Selector = 'div[jscontroller="SC7lYd"]';
// content.ts (abridged)
const observer = new MutationObserver(async () => {
  const sites = await storageService.getSites();            // chrome.storage.sync "mysites"
  if (sites) {
    const resultItems = document.querySelectorAll('div[jscontroller="SC7lYd"]');
    for (const site of sites)
      for (let index = 0; index < resultItems.length; index++) {
        if (resultItems[index].innerText.indexOf(site.hostname) > -1) highlightLink(resultItems[index]);
        resultItems[index].setAttribute('data-rank', String(getPlacement(index + 1)));
        showRankForResultItem(resultItems[index]);           // adds class "serp-rank"
      }
  }
});
const getPlacement = (i) => Number(new URLSearchParams(location.search).get('start')) + i;
```

```css
/* content.css */
.serp-rank::before { content: attr(data-rank) !important; position: absolute; margin-inline-start: -1rem; font-size: smaller !important }
.serptrends-item::before { content: attr(data-rank) !important; font-size: smaller !important }
.serptrends-item > div { background-color: #fff8dc !important; padding: 1rem !important }
```

These are the rules, stated plainly:

1. **What gets a number:** every element matching `div[jscontroller="SC7lYd"]`, in document order, wherever it appears on the page. Nothing else is numbered. Whether ads, a map pack or a featured snippet count depends only on whether Google renders them with that `jscontroller` value.
2. **The number** is `start + index`. `start` is the URL's `start` parameter, or 0 when it is missing. On page 2 (`start=10`) numbering therefore **begins at 11, whatever page 1 showed**. Page 1 often numbers only 7 to 9 items, so 8, 9 or 10 can be skipped. The extension's rank is "10 + position on page 2", not a running count.
3. **Numbers appear only if a site is configured.** If the extension's `mysites` list is empty or missing, it draws nothing. rankcheck seeds the list (see the design).
4. **Matching (the yellow highlight)** happens when the result's visible text contains the configured hostname with `www.` removed. This is a substring test over the whole result text. It matches subdomains (`en.wikipedia.org` contains `wikipedia.org`). It also matches look-alikes (`myexample.com`) and snippets that merely mention the domain.
5. **It numbers only when the DOM changes, and renumbers on every change**, through the MutationObserver. A page that never changes after the content script starts gets **no numbers**. A static fixture page served at a Google URL stayed unnumbered until a script appended one element 0.8 s after load; then it was numbered 11, 12, 13 on `start=10`. Live Google pages keep changing after load, so the numbers appeared there. Expanding a "People also ask" question or a carousel can change the numbers. rankcheck never interacts with the page, so the numbers stay stable once the page is quiet.
6. **The popup sends its own search to Google.** When the popup is opened on a Google page, it fetches the same search with `num=100` in the background. That is an extra automated query, and `num=100` no longer works anyway. rankcheck never opens the popup. Only the content script runs.

## What it numbers on live results (three manual-paced searches)

On 2026-12-05 three searches ran about a minute apart, with headless Chrome 158 and the real 0.8.1 package loaded and seeded with `wikipedia.org`. They used `www.google.com` with `hl=en&gl=us`. Google showed "Unknown, can't determine location", so no location-based features appeared. There was no captcha and nothing was clicked. The JSON, HTML and screenshots are kept outside the repository with the task's scratch material.

| Query | Numbered | Seen on the page but **not numbered** |
|---|---|---|
| `how many ounces in a cup` | 7 web results (1 to 7) | AI Overview and its source cards, unit converter, People also ask (4 questions), Short videos carousel, a YouTube video result placed between results 2 and 3, People also search for |
| `car insurance quotes` | 9 web results (1 to 9) | AI Overview and source cards, People also ask, result-level chips under a result, People also search for. **No ads were shown.** |
| `wikipedia` | 7 web results (1 to 7) | AI Overview, "What people are saying" (discussions carousel), Images block, language sitelink chips under result 1, People also search for |

From these runs:

- A result with **sitelinks or chips** gets one number. The sitelinks are not numbered separately.
- **Several results from one site** are numbered separately: `www.wikipedia.org` was 1, `en.wikipedia.org/wiki/Main_Page` was 2, and `en.wikipedia.org/wiki/Wikipedia` was 4.
- The highlight matched results 1, 2, 4 and 7: `www.wikipedia.org` and `en.wikipedia.org` pages. It did not match result 3, the Google Play app page whose text does not contain `wikipedia.org`.
- A **video result** (YouTube) inside the web results was **not numbered**.
- **People also ask, AI Overview, carousels and Images** are not numbered.

## Result links no longer carry the destination URL

In all three pages, every result link was `href="/goto?url=<opaque token>"` with `ping="/url?...&url=<opaque token>"`. The destination address did not appear anywhere in the result's markup. The only readable address was the displayed `<cite>` text, for example `https://www.allstate.com › auto-insurance`: the scheme and host, plus a breadcrumb path that may be shortened. Consequences for rankcheck:

- Domain matching uses the host shown in `<cite>`. The extension effectively does the same, because its innerText test sees that text.
- The "exact URL" column records the **displayed** URL and the result title. Resolving the real address would mean following `/goto`, which is a click on the result, and the design forbids that.
- If a page does carry direct `http(s)://` links (older layouts, other regions), rankcheck records that link as the exact URL.

## Still unverified

These must be checked with fixtures saved on the friend's machine, from their network and location (WP13):

- **Text ads** (top and bottom): expected *not* numbered. Historically they use `[data-text-ad]` markup, not `jscontroller="SC7lYd"`. None were shown in the three checks.
- **Map pack (local results)**: expected not numbered. It was not shown because the location was unknown.
- **Featured snippet**, if Google still shows one alongside AI Overviews: unknown. Count it exactly when it carries `SC7lYd`.
- **Top stories, video packs and shopping units**: not numbered when they are carousels (seen). Single video results were not numbered (seen once).
- **Page 2**: numbering from 11 follows from the source. The real extension numbered an offline fixture served at a Google URL with `start=10` as 11, 12, 13. It has not been observed on a live page 2.
