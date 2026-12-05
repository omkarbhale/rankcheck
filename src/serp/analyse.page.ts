// Page-side: classifies a Google page and reads the numbered results (docs/design.md, "Counting rules").
//
// `analysePage` is sent to the browser as source text, so it must be self-contained: nothing from module scope
// may be used inside it, only its argument and the page's own globals.
import type { SerpAnalyseSource, SerpAnalysis, SerpItem, SerpKind, SerpPageScriptOptions } from '../contracts/index.ts';

function analysePage(opts: SerpPageScriptOptions): SerpAnalysis {
  const clean = (value: string | null | undefined): string => (value ?? '').replace(/\s+/g, ' ').trim();

  // Same form as `domainOf` in match.ts: lower case, ASCII, without a trailing dot or a leading 'www.'.
  const hostOf = (shown: string): string | null => {
    // A <cite> reads 'https://www.example.com › shoes › trail', sometimes without the scheme.
    const token = (shown.split('›')[0] ?? '').trim().split(/\s+/)[0] ?? '';
    if (!token) return null;
    let hostname: string;
    try {
      hostname = new URL(/^https?:\/\//i.test(token) ? token : `https://${token}`).hostname;
    } catch {
      return null;
    }
    const host = hostname.replace(/\.$/, '').replace(/^www\./, '');
    // A cite can also be a label such as 'YouTube' or '1.2K+ views', which is not a host.
    return /\.(?:[a-z]{2,}|xn--[a-z0-9-]+)$/.test(host) ? host : null;
  };

  // The title link's address, only when it names the destination itself. Google's /goto and /url redirectors
  // are never resolved.
  const directHref = (item: Element): string => {
    const href = item.querySelector('h3')?.closest('a')?.getAttribute('href') ?? '';
    if (!/^https?:\/\//i.test(href)) return '';
    let url: URL;
    try {
      url = new URL(href);
    } catch {
      return '';
    }
    const redirector = /(?:^|\.)google\.[a-z.]+$/.test(url.hostname) && /^\/(?:goto|url)$/.test(url.pathname);
    return redirector ? '' : href;
  };

  const start = Number(new URLSearchParams(location.search).get(opts.startParam)) || 0;

  // The mark lets the decoration script outline exactly the element that was read here.
  const mark = 'data-rankcheck-index';
  for (const old of document.querySelectorAll(`[${mark}]`)) old.removeAttribute(mark);

  let extensionActive = false;
  const items: SerpItem[] = Array.from(document.querySelectorAll<HTMLElement>(opts.resultSelector), (el, index) => {
    el.setAttribute(mark, String(index));
    const dataRank = el.getAttribute('data-rank') ?? '';
    const extensionRank = /^\d+$/.test(dataRank) ? Number(dataRank) : null;
    if (extensionRank !== null && el.classList.contains('serp-rank')) extensionActive = true;
    const shownUrl = directHref(el) || clean(el.querySelector('cite')?.textContent);
    return {
      index,
      builtinRank: start + index + 1,
      extensionRank,
      extensionHighlighted: el.classList.contains('serptrends-item'),
      shownUrl,
      host: hostOf(shownUrl),
      title: clean(el.querySelector('h3')?.textContent),
      text: (el.innerText ?? '').trim().slice(0, 2000),
    };
  });

  const resultTitleCount = document.querySelectorAll('#rso a h3').length;

  const classify = (): SerpKind => {
    if (/^consent\.google\.[a-z.]+$/.test(location.hostname)) return 'consent';
    if (location.pathname.startsWith('/sorry/')) {
      const solvable = document.querySelector('#captcha-form, iframe[src*="recaptcha"], iframe[title="reCAPTCHA"]');
      return solvable ? 'captcha' : 'hard-block';
    }
    // The in-page "Before you continue" dialog, recognised by Google's ids so that any language works.
    const dialog = document.querySelectorAll(
      '#CXQnmb, [role="dialog"] #L2AGLb, [role="dialog"] #W0wltc, [role="dialog"] form[action*="//consent.google."]',
    );
    if (Array.from(dialog).some((el) => el.getClientRects().length > 0)) return 'consent';
    if (location.pathname !== '/search') return 'unexpected';
    if (items.length > 0 || resultTitleCount > 0) return 'results';
    // "No results" needs positive evidence, or an unreadable page would be recorded as "not in the top 20".
    const area = document.querySelector<HTMLElement>('#search, #rso');
    const top = document.querySelector<HTMLElement>('#topstuff');
    const message = /did not match any|no results found for/i.test(`${top?.innerText ?? ''} ${area?.innerText ?? ''}`);
    const suggestions = top?.querySelector('.card-section ul') ?? null;
    const empty = area !== null && document.querySelector('#search a[href], #rso a[href]') === null;
    return message || suggestions !== null || empty ? 'no-results' : 'unexpected';
  };

  const next = document.querySelector(opts.nextLinkSelector);
  const nextPageHref = next?.getAttribute('href') ? (next as HTMLAnchorElement).href : null;

  return {
    kind: classify(),
    start,
    items,
    resultTitleCount,
    extensionActive,
    nextPageHref,
    // The link in "Showing results for …". "Did you mean" has no such id, as the results are then not corrected.
    correctedQuery: clean(document.querySelector('#fprsl')?.textContent) || null,
  };
}

export const SERP_ANALYSE_SOURCE: SerpAnalyseSource = analysePage.toString();
