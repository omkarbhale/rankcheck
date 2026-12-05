import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import type { Browser, Page } from 'puppeteer-core';
import type { HandoffChannel, HandoffClientMsg, HandoffServerMsg, SearchTab } from '../contracts/index.ts';
import {
  attachFakeGoogle,
  CAPTCHA_ORIGIN,
  CAPTCHA_TARGETS,
  launchTestChrome,
  testChromeSkip,
  type FakeGoogle,
} from '../../test/fake-google/index.ts';
import { createHandoffBridge, jpegWidth, MAX_UNACKED_FRAMES } from './bridge.ts';
import { bridgeTab, serveHandoffView, type ViewServer } from './testing.ts';

// A plain JavaScript module of the UI, so it has no types here.
const view = await import(new URL('../../ui/handoff-view.js', import.meta.url).href);

type Frame = Extract<HandoffServerMsg, { type: 'frame' }>;

/** The UI's end of the channel, as the bridge sees it. */
class Client implements HandoffChannel {
  readonly frames: Frame[] = [];
  /** Acknowledge each frame as it comes, as a fast UI does. */
  autoAck = true;
  readonly #listeners = new Set<(msg: HandoffClientMsg) => void>();

  send(msg: HandoffServerMsg): void {
    if (msg.type !== 'frame') return;
    this.frames.push(msg);
    if (this.autoAck) setImmediate(() => this.emit({ type: 'ack', seq: msg.seq }));
  }

  onMessage(listener: (msg: HandoffClientMsg) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  emit(msg: HandoffClientMsg): void {
    for (const listener of this.#listeners) listener(msg);
  }

  get listening(): number {
    return this.#listeners.size;
  }
}

async function until(condition: () => unknown, what: string, timeoutMs = 15_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The start of a JPEG: an APP0 segment, then a start-of-frame segment of this width. */
function jpeg(width: number): string {
  const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 11, 8, 0, 100, 0, 0, 1, 1, 0x11, 0]);
  bytes.writeUInt16BE(width, 15);
  return bytes.toString('base64');
}

function fakeTab(url = 'https://www.google.com/sorry/index?continue=x') {
  const sent: { method: string; params: any }[] = [];
  const listeners = new Set<(params: any) => void>();
  const navigated: string[] = [];
  const state = { url, fail: null as string | null, stall: null as Promise<void> | null };
  const cdp = {
    async send(method: string, params?: object) {
      sent.push({ method, params });
      if (method.startsWith('Input.')) await state.stall;
      if (method === state.fail) throw new Error(`${method} refused`);
      return method === 'Page.getFrameTree' ? { frameTree: { frame: { url: state.url } } } : {};
    },
    on: (_: string, listener: (params: any) => void) => void listeners.add(listener),
    off: (_: string, listener: (params: any) => void) => void listeners.delete(listener),
  };
  const tab = {
    id: 'fake',
    cdp: () => cdp,
    async navigate(target: string) {
      navigated.push(target);
      return { finalUrl: target, httpStatus: 200, loadMs: 1 };
    },
  } as unknown as SearchTab;
  const frame = (id: number, meta: object = {}, width = 1000) => {
    const metadata = {
      deviceWidth: 1000,
      deviceHeight: 800,
      offsetTop: 0,
      pageScaleFactor: 1,
      scrollOffsetX: 0,
      scrollOffsetY: 0,
      timestamp: 1,
      ...meta,
    };
    for (const listener of listeners) listener({ data: jpeg(width), metadata, sessionId: id });
  };
  const params = (method: string) => sent.filter((c) => c.method === method).map((c) => c.params);
  const acked = () => params('Page.screencastFrameAck').map((p) => p.sessionId);
  return { tab, sent, params, acked, frame, listeners, navigated, state };
}

describe('bridge (fake CDP)', () => {
  let fake: ReturnType<typeof fakeTab>;
  let client: Client;
  let bridge: ReturnType<typeof createHandoffBridge>;

  beforeEach(async () => {
    fake = fakeTab();
    client = new Client();
    client.autoAck = false;
    bridge = createHandoffBridge();
    await bridge.start(fake.tab, client);
  });

  const seqs = () => client.frames.map((f) => f.seq);

  test('starts the screencast', () => {
    assert.deepEqual(fake.params('Page.startScreencast'), [
      { format: 'jpeg', quality: 70, maxWidth: 1366, maxHeight: 900, everyNthFrame: 1 },
    ]);
  });

  test('forwards the contract metadata only', () => {
    fake.frame(7);
    assert.deepEqual(client.frames[0]!.meta, {
      deviceWidth: 1000,
      deviceHeight: 800,
      offsetTop: 0,
      pageScaleFactor: 1,
      scrollOffsetX: 0,
      scrollOffsetY: 0,
    });
  });

  test('acknowledges to Chrome only after the view does', () => {
    fake.frame(7);
    fake.frame(8);
    assert.deepEqual(fake.acked(), []);
    client.emit({ type: 'ack', seq: seqs()[0]! });
    assert.deepEqual(fake.acked(), [7]);
    client.emit({ type: 'ack', seq: seqs()[0]! });
    assert.deepEqual(fake.acked(), [7], 'a repeated ack counts once');
    client.emit({ type: 'ack', seq: seqs()[1]! });
    assert.deepEqual(fake.acked(), [7, 8]);
  });

  test('holds back all but two frames, then sends the newest, and answers Chrome once per frame', () => {
    for (const id of [1, 2, 3, 4, 5]) fake.frame(id, { scrollOffsetY: id });
    assert.equal(client.frames.length, MAX_UNACKED_FRAMES);
    client.emit({ type: 'ack', seq: seqs()[0]! });
    assert.deepEqual(
      client.frames.map((f) => f.meta.scrollOffsetY),
      [1, 2, 5],
    );
    assert.deepEqual(fake.acked(), [1, 3, 4]);
    client.emit({ type: 'ack', seq: seqs()[2]! });
    assert.deepEqual(fake.acked(), [1, 3, 4, 2, 5]);
  });

  test('seq 0 sends the newest frame again and frees the stream', () => {
    client.emit({ type: 'ack', seq: 0 });
    assert.equal(client.frames.length, 0, 'nothing captured yet');
    for (const id of [1, 2, 3]) fake.frame(id, { scrollOffsetY: id });
    client.emit({ type: 'ack', seq: 0 });
    assert.equal(client.frames.at(-1)!.meta.scrollOffsetY, 3);
    assert.deepEqual(fake.acked(), [1, 2, 3]);
    client.emit({ type: 'ack', seq: seqs().at(-1)! });
    assert.deepEqual(fake.acked(), [1, 2, 3], 'Chrome is not answered twice');
    fake.frame(4);
    assert.equal(client.frames.length, 4);
  });

  const mouse = (over: Partial<Extract<HandoffClientMsg, { type: 'mouse' }>> = {}): HandoffClientMsg => ({
    type: 'mouse',
    action: 'down',
    x: 100,
    y: 80,
    button: 'left',
    clickCount: 1,
    modifiers: 0,
    ...over,
  });

  test('maps frame pixels to CSS pixels with the last frame', async () => {
    client.emit(mouse());
    assert.deepEqual(fake.params('Input.dispatchMouseEvent'), [], 'no frame yet, nothing to aim at');
    fake.frame(1, { offsetTop: 10, pageScaleFactor: 2 }, 500); // drawn at half size
    client.emit(mouse());
    await pause(10);
    const [pressed] = fake.params('Input.dispatchMouseEvent');
    assert.deepEqual(pressed, {
      type: 'mousePressed',
      x: 100, // 100 / 0.5 / 2
      y: 75, // (80 / 0.5 - 10) / 2
      button: 'left',
      buttons: 1,
      clickCount: 1,
      modifiers: 0,
    });
  });

  test('moves, releases and wheel turns', async () => {
    fake.frame(1);
    client.emit(mouse({ action: 'move', button: 'none', clickCount: 0 }));
    client.emit(mouse({ action: 'up' }));
    client.emit(mouse({ action: 'wheel', button: 'none', clickCount: 0, deltaY: 120 }));
    await pause(10);
    const events = fake.params('Input.dispatchMouseEvent');
    assert.deepEqual(
      events.map((e) => [e.type, e.buttons]),
      [
        ['mouseMoved', 0],
        ['mouseReleased', 0],
        ['mouseWheel', 0],
      ],
    );
    assert.deepEqual([events[2].deltaX, events[2].deltaY], [0, 120]);
  });

  test('input waits its turn, and waiting mouse moves collapse into the newest', async () => {
    fake.frame(1);
    let release!: () => void;
    fake.state.stall = new Promise((resolve) => (release = resolve));
    client.emit(mouse());
    for (const x of [1, 2, 3]) client.emit(mouse({ action: 'move', x }));
    client.emit(mouse({ action: 'up' }));
    client.emit({ type: 'text', text: 'after' });
    await pause(10);
    assert.equal(fake.params('Input.dispatchMouseEvent').length, 1, 'only the press has gone');
    release();
    await pause(10);
    assert.deepEqual(
      fake.params('Input.dispatchMouseEvent').map((e) => [e.type, e.x]),
      [
        ['mousePressed', 100],
        ['mouseMoved', 3],
        ['mouseReleased', 100],
      ],
    );
    assert.deepEqual(fake.params('Input.insertText'), [{ text: 'after' }]);
  });

  test('named keys carry their virtual key code; typed text is inserted', async () => {
    const keys = ['Enter', 'Tab', 'Backspace', 'ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown'];
    for (const key of keys) client.emit({ type: 'key', action: 'down', key, code: key, modifiers: 0 });
    client.emit({ type: 'key', action: 'up', key: 'Enter', code: 'Enter', modifiers: 8 });
    client.emit({ type: 'text', text: 'héllo' });
    await pause(10);
    const events = fake.params('Input.dispatchKeyEvent');
    assert.deepEqual(
      events.map((e) => e.windowsVirtualKeyCode),
      [13, 9, 8, 37, 38, 39, 40, 13],
    );
    assert.deepEqual([events[0].type, events[0].text], ['keyDown', '\r']);
    assert.equal(events[1].type, 'rawKeyDown');
    assert.deepEqual([events[7].type, events[7].text, events[7].modifiers], ['keyUp', undefined, 8]);
    assert.deepEqual(fake.params('Input.insertText'), [{ text: 'héllo' }]);
  });

  test('reload loads the /sorry/ or consent page again, and nothing else', async () => {
    for (const url of [
      'https://www.google.com/sorry/index?continue=x',
      'https://consent.google.com/ml?continue=x',
      'https://www.google.com/search?q=x',
    ]) {
      fake.state.url = url;
      client.emit({ type: 'reload' });
      await pause(10);
    }
    assert.deepEqual(fake.navigated, [
      'https://www.google.com/sorry/index?continue=x',
      'https://consent.google.com/ml?continue=x',
    ]);
  });

  test('open-visible is left to the engine', () => {
    const before = fake.sent.length;
    client.emit({ type: 'open-visible' });
    assert.equal(fake.sent.length, before);
  });

  test('stop() ends the screencast and stops listening; a second stop does nothing', async () => {
    await bridge.stop();
    await bridge.stop();
    assert.equal(fake.params('Page.stopScreencast').length, 1);
    assert.equal(client.listening, 0);
    assert.equal(fake.listeners.size, 0);
  });

  test('an ack left over from an earlier hand-off does not count for the next one', async () => {
    fake.frame(1);
    const old = seqs()[0]!;
    await bridge.stop();
    await bridge.start(fake.tab, client);
    fake.frame(2);
    client.emit({ type: 'ack', seq: old });
    assert.deepEqual(fake.acked(), []);
  });

  test('a failed start rejects and leaves nothing attached', async () => {
    await bridge.stop();
    fake.state.fail = 'Page.startScreencast';
    await assert.rejects(bridge.start(fake.tab, client), /refused/);
    assert.equal(client.listening, 0);
    assert.equal(fake.listeners.size, 0);
  });

  test('refused input is reported, not thrown', async () => {
    const errors: unknown[] = [];
    bridge = createHandoffBridge({ onError: (error) => errors.push(error) });
    await bridge.start(fake.tab, client);
    fake.state.fail = 'Input.insertText';
    client.emit({ type: 'text', text: 'x' });
    await pause(10);
    assert.equal(errors.length, 1);
  });

  test('jpegWidth reads the frame header, and gives null without one', () => {
    assert.equal(jpegWidth(Buffer.from(jpeg(683), 'base64')), 683);
    assert.equal(jpegWidth(Buffer.from('not a jpeg')), null);
  });
});

describe('view helpers (no browser)', () => {
  const box = { left: 10, top: 20, width: 800, height: 800 };

  test('a pointer position becomes frame pixels, with the picture letterboxed', () => {
    const frame = { width: 400, height: 200 }; // drawn at 2x, 200 px of margin above and below
    assert.deepEqual(view.framePoint(110, 320, box, frame), { x: 50, y: 50, inside: true });
    assert.deepEqual(view.framePoint(110, 30, box, frame), { x: 50, y: 0, inside: false });
    assert.deepEqual(view.framePoint(2000, 320, box, frame), { x: 400, y: 50, inside: false });
  });

  const key = (name: string, over: object = {}) => ({ key: name, code: name, ...over });

  test('typed characters become text; other keys stay keys', () => {
    assert.deepEqual(view.keyMessage('down', key('a')), { type: 'text', text: 'a' });
    assert.equal(view.keyMessage('up', key('a')), null);
    assert.deepEqual(view.keyMessage('down', key('Enter', { shiftKey: true })), {
      type: 'key',
      action: 'down',
      key: 'Enter',
      code: 'Enter',
      modifiers: 8,
    });
    assert.equal(view.keyMessage('down', key(' ')).text, ' ');
    assert.equal(view.keyMessage('down', key('a', { ctrlKey: true })).type, 'key');
    const altGraph = { ctrlKey: true, altKey: true, getModifierState: (m: string) => m === 'AltGraph' };
    assert.deepEqual(view.keyMessage('down', key('@', altGraph)), { type: 'text', text: '@' });
  });

  test('paste shortcuts and dead keys send nothing', () => {
    assert.equal(view.keyMessage('down', key('v', { ctrlKey: true })), null);
    assert.equal(view.keyMessage('down', key('Dead')), null);
  });
});

const CAPTCHA_URL = 'https://www.google.com/search?q=captcha-once';

describe('with headless Chrome and the fake captcha', { skip: testChromeSkip(), timeout: 180_000 }, () => {
  let browser: Browser;
  let fake: FakeGoogle;
  let page: Page;
  let tab: SearchTab;

  before(async () => {
    browser = await launchTestChrome();
    fake = await attachFakeGoogle(browser);
    page = await browser.newPage();
    await page.setViewport({ width: 1366, height: 900 });
    tab = await bridgeTab(page);
  });
  after(async () => {
    await browser?.close();
  });

  const captchaFrame = async () => {
    const frame = await page.waitForFrame((candidate) => candidate.url().startsWith(CAPTCHA_ORIGIN));
    await frame.waitForSelector('#solve');
    return frame;
  };

  async function openCaptcha(): Promise<void> {
    fake.reset();
    await page.goto(CAPTCHA_URL);
    await captchaFrame();
  }

  /** A click as the view sends it: in the pixels of the newest frame. */
  function click(client: Client, css: { x: number; y: number }): void {
    const { jpegBase64, meta } = client.frames.at(-1)!;
    const scale = jpegWidth(Buffer.from(jpegBase64, 'base64'))! / meta.deviceWidth;
    const at = {
      x: css.x * meta.pageScaleFactor * scale,
      y: (css.y * meta.pageScaleFactor + meta.offsetTop) * scale,
    };
    for (const action of ['move', 'down', 'up'] as const) {
      const button = action === 'move' ? 'none' : 'left';
      client.emit({ type: 'mouse', action, ...at, button, clickCount: action === 'move' ? 0 : 1, modifiers: 0 });
    }
  }

  const solved = () => page.url() === CAPTCHA_URL;
  const typed = () => page.$eval('#fg-typed', (output) => output.textContent);

  for (const [name, options, width] of [
    ['full-size frames', {}, 1366],
    ['frames shrunk to half', { maxWidth: 683, maxHeight: 450 }, 683],
  ] as const) {
    test(`${name}: typing reaches the iframe's input and a click solves the check`, async () => {
      await openCaptcha();
      const client = new Client();
      const errors: unknown[] = [];
      const bridge = createHandoffBridge({ ...options, onError: (error) => errors.push(error) });
      await bridge.start(tab, client);
      try {
        await until(() => client.frames.length > 0, 'a frame');
        assert.equal(jpegWidth(Buffer.from(client.frames[0]!.jpegBase64, 'base64')), width);

        click(client, CAPTCHA_TARGETS.input);
        client.emit({ type: 'text', text: 'hello' });
        await until(async () => (await typed()) === 'hello', 'the typed text');
        for (const action of ['down', 'up'] as const) {
          client.emit({ type: 'key', action, key: 'Backspace', code: 'Backspace', modifiers: 0 });
        }
        await until(async () => (await typed()) === 'hell', 'the backspace');

        click(client, CAPTCHA_TARGETS.button);
        await until(solved, 'the results page');
        assert.deepEqual(errors, []);
        assert.deepEqual(fake.errors, []);
      } finally {
        await bridge.stop();
      }
    });
  }

  test('a view that never acknowledges gets two frames, however much the page changes', async () => {
    await openCaptcha();
    await page.evaluate(() => {
      setInterval(() => (document.body.style.background = `hsl(${Date.now() % 360} 80% 80%)`), 30);
    });
    const client = new Client();
    client.autoAck = false;
    const bridge = createHandoffBridge();
    await bridge.start(tab, client);
    try {
      await until(() => client.frames.length === MAX_UNACKED_FRAMES, 'two frames');
      await pause(1500);
      assert.equal(client.frames.length, MAX_UNACKED_FRAMES);

      // Acknowledging one at a time keeps the stream going and never lets more than two wait.
      for (let acked = 0; acked < 10; acked += 1) {
        client.emit({ type: 'ack', seq: client.frames[acked]!.seq });
        await until(() => client.frames.length > acked + MAX_UNACKED_FRAMES, `frame after ack ${acked + 1}`);
        assert.ok(client.frames.length - (acked + 1) <= MAX_UNACKED_FRAMES);
      }
    } finally {
      await bridge.stop();
    }
  });

  test('a background tab is streamed too, and nothing arrives after stop()', async () => {
    await openCaptcha();
    const other = await browser.newPage();
    await other.bringToFront();
    const client = new Client();
    const bridge = createHandoffBridge();
    await bridge.start(tab, client);
    try {
      await until(() => client.frames.length > 0, 'a frame');
    } finally {
      await bridge.stop();
      await other.close();
    }
    const count = client.frames.length;
    await page.evaluate(() => (document.body.style.background = 'red'));
    await pause(500);
    assert.equal(client.frames.length, count);
  });

  test('the wheel scrolls the page, and input after it still arrives', async () => {
    await openCaptcha();
    await page.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<div style="height: 3000px"></div>'));
    const client = new Client();
    const bridge = createHandoffBridge();
    await bridge.start(tab, client);
    try {
      await until(() => client.frames.length > 0, 'a frame');
      const wheel = { type: 'mouse', action: 'wheel', button: 'none', clickCount: 0, modifiers: 0 } as const;
      client.emit({ ...wheel, x: 600, y: 600, deltaX: 0, deltaY: 40 });
      await until(() => page.evaluate(() => scrollY > 0), 'the scroll');
      await until(() => client.frames.at(-1)!.meta.scrollOffsetY > 0, 'a frame of the scrolled page');
      const scrolled = await page.evaluate(() => scrollY);
      click(client, { x: CAPTCHA_TARGETS.button.x, y: CAPTCHA_TARGETS.button.y - scrolled });
      await until(solved, 'the results page');
    } finally {
      await bridge.stop();
    }
  });

  test('reload loads the captcha page again', async () => {
    await openCaptcha();
    await page.evaluate(() => ((window as any).beforeReload = true));
    const client = new Client();
    const bridge = createHandoffBridge();
    await bridge.start(tab, client);
    try {
      client.emit({ type: 'reload' });
      await until(
        () => page.evaluate(() => !(window as any).beforeReload).catch(() => false), // false while navigating
        'the reloaded page',
      );
      assert.equal(new URL(page.url()).pathname, '/sorry/index');
    } finally {
      await bridge.stop();
    }
  });

  describe('through the view in a page of its own', () => {
    let server: ViewServer;
    let ui: Page;

    before(async () => {
      server = await serveHandoffView();
      // Its own window, so that the worker tab coming to the front does not hide it.
      ui = await (await browser.createBrowserContext()).newPage();
      await ui.setViewport({ width: 960, height: 760 });
    });
    after(async () => {
      await server?.close();
    });

    /** The viewport position, in the UI page, of a CSS position in the worker tab. */
    const onCanvas = (target: { x: number; y: number }) =>
      ui.$eval(
        'canvas',
        (canvas, { x, y }) => {
          const rect = canvas.getBoundingClientRect();
          const scale = Math.min(canvas.clientWidth / canvas.width, canvas.clientHeight / canvas.height);
          const pixels = canvas.width / 1366; // frame pixels per CSS pixel of the worker tab
          return {
            x: rect.left + canvas.clientLeft + (canvas.clientWidth - canvas.width * scale) / 2 + x * pixels * scale,
            y: rect.top + canvas.clientTop + (canvas.clientHeight - canvas.height * scale) / 2 + y * pixels * scale,
          };
        },
        target,
      );

    test('a view opened after the first frames shows the page, and real clicks and keys solve it', async () => {
      await openCaptcha();
      const bridge = createHandoffBridge();
      await bridge.start(tab, server.channel);
      try {
        await pause(1500); // the first frames go to nobody, and the page is still
        await ui.goto(server.url);
        await ui.waitForSelector('canvas[data-handoff-state="live"]');
        assert.equal(await ui.$eval('.handoff-state', (label) => label.textContent), 'Live');

        const input = await onCanvas(CAPTCHA_TARGETS.input);
        await ui.mouse.click(input.x, input.y);
        await ui.keyboard.type('seen it');
        await until(async () => (await typed()) === 'seen it', 'the typed text');
        await ui.keyboard.press('Backspace');
        await until(async () => (await typed()) === 'seen i', 'the backspace');

        const button = await onCanvas(CAPTCHA_TARGETS.button);
        await ui.mouse.click(button.x, button.y);
        await until(solved, 'the results page');

        server.channel.send({ type: 'ended', outcome: 'resolved' });
        await ui.waitForSelector('canvas[data-handoff-state="ended"]');
      } finally {
        await bridge.stop();
      }
    });

    test('keys are not sent once the canvas has lost focus', async () => {
      await openCaptcha();
      const received: HandoffClientMsg[] = [];
      const off = server.channel.onMessage((msg) => msg.type !== 'ack' && received.push(msg));
      const bridge = createHandoffBridge();
      await bridge.start(tab, server.channel);
      try {
        await ui.goto(server.url);
        await ui.waitForSelector('canvas[data-handoff-state="live"]');
        await ui.mouse.move(100, 100);
        await ui.keyboard.press('a');
        await pause(200);
        assert.equal(received.length, 0, 'not focused yet');

        await ui.focus('canvas');
        await ui.keyboard.press('a');
        await until(() => received.length === 1, 'the key');
        await ui.keyboard.down('Control');
        await ui.keyboard.press('m');
        await ui.keyboard.up('Control');
        await ui.keyboard.press('b');
        await pause(200);
        assert.deepEqual(
          received.filter((msg) => msg.type === 'text'),
          [{ type: 'text', text: 'a' }],
        );
        assert.equal(await ui.$eval('canvas', (canvas) => canvas === document.activeElement), false);
      } finally {
        off();
        await bridge.stop();
      }
    });
  });
});
