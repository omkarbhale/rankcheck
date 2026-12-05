// The two network guards of the worker browser: where it may navigate, and what it may never request.

/** `consent.google.<tld>`, including two-part country endings such as `co.uk` and `com.au`. */
const CONSENT_HOST = /^consent\.google\.([a-z]{2,3}|com?\.[a-z]{2})$/;
const GOOGLE_HOST = /(^|\.)google\.([a-z]{2,3}|com?\.[a-z]{2})$/;
/** Google's click redirectors. A request to one registers as a click on a result. */
const REDIRECTOR_PATHS = ['/goto', '/url'];

/**
 * True for the only pages rankcheck itself may open: results and `/sorry/` pages on the configured Google host,
 * and Google's consent pages. Results are never opened.
 */
export function isAllowedNavigation(url: string, googleDomain: string): boolean {
  const target = URL.parse(url);
  if (!target || target.protocol !== 'https:' || target.port || target.username || target.password) return false;
  if (CONSENT_HOST.test(target.hostname)) return true;
  if (target.hostname !== googleDomain.toLowerCase()) return false;
  return (target.pathname === '/search' && target.search.length > 1) || target.pathname.startsWith('/sorry/');
}

/** Lower-case punycode host without `www.`, or null when the text is not a plain host name. */
export function normaliseDomain(domain: string): string | null {
  const text = domain.trim().replace(/\.$/, '');
  if (!text || /[\s/\\?#@:*]/.test(text)) return null;
  return URL.parse(`http://${text}`)?.hostname.replace(/^www\./, '') || null;
}

const isWithin = (host: string, domain: string): boolean => host === domain || host.endsWith(`.${domain}`);

/**
 * The row domains that can be blocked. A domain that contains the search host itself is left out, because blocking
 * it would block every search.
 */
export function blockableDomains(domains: string[], googleDomain: string): string[] {
  const search = googleDomain.toLowerCase();
  const hosts = domains.map(normaliseDomain).filter((host) => host !== null);
  return [...new Set(hosts)].filter((host) => !isWithin(search, host));
}

/**
 * `Fetch` patterns that pick out the requests to look at: `*` matches any text and `\?` a literal question mark.
 * They can match more than intended (a URL inside a query string), so `isBlockedRequest` has the last word.
 */
export function blockPatterns(blockable: string[]): string[] {
  const redirectors = REDIRECTOR_PATHS.flatMap((path) => [`*://*.google.*${path}*`, `*://google.*${path}*`]);
  const domains = blockable.flatMap((domain) =>
    [domain, `*.${domain}`].flatMap((host) => [`*://${host}/*`, `*://${host}:*/*`]),
  );
  return [...redirectors, ...domains];
}

/** True for a blocked domain or its subdomains, and always for Google's click redirectors. */
export function isBlockedRequest(url: string, blockable: string[]): boolean {
  const target = URL.parse(url);
  if (!target) return false;
  const host = target.hostname.replace(/\.$/, '');
  if (GOOGLE_HOST.test(host) && REDIRECTOR_PATHS.includes(target.pathname)) return true;
  return blockable.some((domain) => isWithin(host, domain));
}
