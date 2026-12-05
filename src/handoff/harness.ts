// Manual check of the live view: solve the fake captcha by hand.
//   RANKCHECK_TEST_CHROME=<path to Chrome> node src/handoff/harness.ts
// then open the printed address in any browser. Nothing leaves the machine.
import { attachFakeGoogle, launchTestChrome } from '../../test/fake-google/index.ts';
import { createHandoffBridge } from './bridge.ts';
import { bridgeTab, serveHandoffView } from './testing.ts';

const browser = await launchTestChrome();
await attachFakeGoogle(browser);
const page = await browser.newPage();
await page.setViewport({ width: 1366, height: 900 });
await page.goto('https://www.google.com/search?q=captcha-once');

const server = await serveHandoffView();
const bridge = createHandoffBridge({ onError: (error) => console.error(error) });
await bridge.start(await bridgeTab(page), server.channel);
console.log(`Open ${server.url} and solve the check. Ctrl+C stops.`);

await page.waitForFunction(() => location.pathname === '/search', { timeout: 0, polling: 250 });
await bridge.stop();
server.channel.send({ type: 'ended', outcome: 'resolved' });
console.log(`Solved: the worker tab is at ${page.url()}`);

await server.close();
await browser.close();
