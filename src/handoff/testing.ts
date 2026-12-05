// Test support: a SearchTab over a plain Puppeteer page, and a tiny page that hosts the live view.
// Used by the tests and by harness.ts. The application uses neither.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Page } from 'puppeteer-core';
import { WebSocketServer } from 'ws';
import type { HandoffChannel, HandoffClientMsg, SearchTab } from '../contracts/index.ts';

/** The two parts of SearchTab the bridge uses, over a Puppeteer page. */
export async function bridgeTab(page: Page): Promise<SearchTab> {
  const session = await page.createCDPSession();
  const tab: Pick<SearchTab, 'id' | 'cdp' | 'navigate'> = {
    id: 'harness',
    cdp: () => session as unknown as ReturnType<SearchTab['cdp']>,
    async navigate(url) {
      const started = Date.now();
      const response = await page.goto(url);
      return { finalUrl: page.url(), httpStatus: response?.status() ?? null, loadMs: Date.now() - started };
    },
  };
  return tab as SearchTab;
}

const PAGE = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<title>rankcheck hand-off harness</title>
<style>
body { font-family: sans-serif; margin: 12px; }
canvas { display: block; width: 900px; height: 620px; border: 1px solid #888; background: #eee; }
canvas:focus { outline: 3px solid #1a73e8; }
button { margin: 8px 8px 0 0; }
</style>
<p>Solve the check below; rankcheck continues by itself.</p>
<canvas></canvas>
<p><button id="reload" type="button">Reload captcha</button></p>
<script type="module">
import { mountHandoffView } from '/handoff-view.js';
const socket = new WebSocket('ws://' + location.host + '/ws');
const listeners = new Set();
socket.onmessage = (event) => listeners.forEach((listener) => listener(JSON.parse(event.data)));
socket.onopen = () => {
  const channel = {
    send: (msg) => socket.send(JSON.stringify(msg)),
    onMessage: (listener) => (listeners.add(listener), () => listeners.delete(listener)),
  };
  mountHandoffView(document.querySelector('canvas'), channel);
  document.getElementById('reload').onclick = () => channel.send({ type: 'reload' });
};
</script>
</html>
`;

export interface ViewServer {
  url: string;
  /** Give this to the bridge. Messages go to every open view. */
  channel: HandoffChannel;
  close(): Promise<void>;
}

/** Serves the view on 127.0.0.1, standing in for WP10's server. */
export async function serveHandoffView(): Promise<ViewServer> {
  const view = readFileSync(new URL('../../ui/handoff-view.js', import.meta.url));
  const server = createServer((request, response) => {
    if (request.url === '/handoff-view.js') {
      response.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' }).end(view);
    } else if (request.url === '/') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(PAGE);
    } else {
      response.writeHead(404).end();
    }
  });
  const sockets = new WebSocketServer({ server, path: '/ws' });
  const listeners = new Set<(msg: HandoffClientMsg) => void>();
  sockets.on('connection', (socket) => {
    socket.on('message', (data) => {
      const msg = JSON.parse(String(data)) as HandoffClientMsg;
      for (const listener of listeners) listener(msg);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
    channel: {
      send(msg) {
        for (const socket of sockets.clients) socket.send(JSON.stringify(msg));
      },
      onMessage(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    async close() {
      for (const socket of sockets.clients) socket.terminate();
      sockets.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
