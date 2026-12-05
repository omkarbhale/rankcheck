// Stands in for WP5's `DomainOf` until src/serp lands; WP11 reconciles the two.
import type { DomainOf } from '../contracts/index.ts';

/**
 * Host of a row's URL, lower-cased, without `www.`; null when the text is not a web address.
 * The scheme is optional, and internationalised hosts come back in their punycode form.
 */
export const domainOf: DomainOf = (rawUrl) => {
  const text = rawUrl.trim();
  if (text === '') return null;
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  // A user name means something like `mailto:` or an e-mail address, not a site.
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) return null;
  const host = url.hostname.replace(/\.$/, '').replace(/^www\./, '');
  // At least two labels, the last with a letter: rejects single words, numbers and IP addresses.
  return /^[^.]+(\.[^.]+)*\.[^.]*[a-z][^.]*$/.test(host) ? host : null;
};
