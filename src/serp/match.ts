// Node-side, pure helpers: the domain of a row's URL, and which numbered result belongs to it.
import type { DomainOf, MatchTarget } from '../contracts/index.ts';

/**
 * The domain of a URL cell: lower case, without a leading 'www.', internationalised names in their ASCII (xn--)
 * form, as the page script writes `SerpItem.host`. A missing scheme is accepted. Null when there is no web host.
 */
export const domainOf: DomainOf = (rawUrl) => {
  let text = rawUrl.trim();
  if (!/^https?:\/\//i.test(text)) {
    // Another scheme, or an e-mail address, is not a web address. 'example.com:8080' is a host with a port.
    if (/^[a-z][a-z0-9+.-]*:(?!\d)/i.test(text) || /^[^/?#]*@/.test(text)) return null;
    text = `https://${text.replace(/^\/\//, '')}`;
  }
  const hostname = URL.parse(text)?.hostname;
  if (!hostname) return null;
  const host = hostname.replace(/\.$/, '').replace(/^www\./, '');
  // At least two labels, the last one a name: rejects 'localhost', 'n/a' and IP addresses.
  return /^(?:[a-z0-9_-]+\.)+(?:[a-z]{2,}|xn--[a-z0-9-]+)$/.test(host) ? host : null;
};

/** The first item, in document order, that belongs to `domain` under the configured match mode (docs/config.md). */
export const matchTarget: MatchTarget = (items, domain, mode) => {
  const target = domainOf(domain);
  if (target === null) return null;
  const matches = items.find((item) => {
    // The extension's own rule: the hostname appears anywhere in the result's text.
    if (mode === 'extension-text') return item.text.includes(target);
    if (item.host === target) return true;
    return mode === 'host' && item.host !== null && item.host.endsWith(`.${target}`);
  });
  return matches ?? null;
};
