// Serves a built-in page at a real Google URL without any request leaving the machine. The rank extension only
// runs on Google hosts, so this is the only way to try it offline.
import type { SearchTab } from '../contracts/index.ts';

/**
 * Answers `url` in this tab with `html` and fails every other request of the tab, using CDP `Fetch`.
 * Returns the function that turns interception off again.
 */
export async function servePage(tab: SearchTab, url: string, html: string): Promise<() => Promise<void>> {
  const cdp = tab.cdp();
  const body = Buffer.from(html).toString('base64');
  const onPaused = (event: { requestId: string; request: { url: string } }): void => {
    const { requestId, request } = event;
    const answer =
      request.url === url
        ? cdp.send('Fetch.fulfillRequest', {
            requestId,
            responseCode: 200,
            responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
            body,
          })
        : cdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
    answer.catch(() => {}); // the tab closed or the request was cancelled
  };
  cdp.on('Fetch.requestPaused', onPaused);
  await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
  return async () => {
    cdp.off('Fetch.requestPaused', onPaused);
    await cdp.send('Fetch.disable');
  };
}

/** The extension's own selector for a numbered result, whatever `serp.result_selector` says. */
export const FIXTURE_RESULT_SELECTOR = 'div[jscontroller="SC7lYd"]';

const result = (host: string, title: string): string =>
  `<div jscontroller="SC7lYd"><a href="https://${host}/"><h3>${title}</h3></a><cite>https://${host}</cite></div>`;

/** A minimal results page in Google's markup. Static on purpose: `settle` has to make the extension number it. */
export const PREFLIGHT_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>rankcheck preflight</title><link rel="icon" href="data:,"></head>
<body><div id="rso">
${result('www.example.org', 'First result')}
${result('www.example.com', 'Second result')}
${result('docs.example.net', 'Third result')}
</div></body></html>`;
