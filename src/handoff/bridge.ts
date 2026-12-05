// The hand-off bridge: streams one headless tab to the UI and forwards the person's input to it.
// The engine owns the 'ended' message and 'open-visible'; this file owns the rest of the protocol.
import type {
  CdpSessionLike,
  HandoffBridge,
  HandoffChannel,
  HandoffClientMsg,
  HandoffServerMsg,
  SearchTab,
} from '../contracts/index.ts';

export interface HandoffBridgeOptions {
  maxWidth?: number;
  maxHeight?: number;
  /** A frame, input event or reload that Chrome refused. The live view carries on. */
  onError?: (error: unknown) => void;
}

/** Frames sent to the view and not yet acknowledged by it. */
export const MAX_UNACKED_FRAMES = 2;
/** How long one input command may take before the next is sent anyway. */
const INPUT_TIMEOUT_MS = 2000;

type FrameMsg = Extract<HandoffServerMsg, { type: 'frame' }>;
type MouseMsg = Extract<HandoffClientMsg, { type: 'mouse' }>;
type KeyMsg = Extract<HandoffClientMsg, { type: 'key' }>;

interface Captured {
  jpegBase64: string;
  meta: FrameMsg['meta'];
  /** Frame pixels per device-independent pixel: below 1 when Chrome shrank the frame to fit. */
  scale: number;
  /** The id to give Page.screencastFrameAck; null once Chrome has been answered. */
  ackId: number | null;
}

const MOUSE_TYPES = { move: 'mouseMoved', down: 'mousePressed', up: 'mouseReleased', wheel: 'mouseWheel' } as const;
const BUTTON_BITS = { left: 1, right: 2, middle: 4, none: 0 } as const;
const VIRTUAL_KEYS: Readonly<Record<string, number>> = {
  Backspace: 8,
  Tab: 9,
  Enter: 13,
  Escape: 27,
  ' ': 32,
  PageUp: 33,
  PageDown: 34,
  End: 35,
  Home: 36,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Delete: 46,
};

/** Width in pixels from a JPEG's start-of-frame segment, or null if there is none. */
export function jpegWidth(jpeg: Buffer): number | null {
  let at = 2; // after the start-of-image marker
  while (at + 9 <= jpeg.length && jpeg[at] === 0xff) {
    const marker = jpeg[at + 1]!;
    // SOF0 to SOF15, without DHT (C4), JPG (C8) and DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return jpeg.readUInt16BE(at + 7);
    }
    at += 2 + jpeg.readUInt16BE(at + 2);
  }
  return null;
}

/** Only these are worth loading again; reloading anything else could send an unpaced search. */
const reloadable = (url: URL): boolean =>
  url.pathname.startsWith('/sorry/') || url.hostname.startsWith('consent.google.');

/** One hand-off: from start() to stop(). */
class LiveView {
  readonly #tab: SearchTab;
  readonly #channel: HandoffChannel;
  readonly #cdp: CdpSessionLike;
  readonly #nextSeq: () => number;
  readonly #onError: (error: unknown) => void;
  #unsubscribe: (() => void) | null = null;
  #unacked: { seq: number; ackId: number | null }[] = [];
  #held: Captured | null = null; // the newest frame, waiting for room
  #superseded: number[] = []; // held frames replaced by newer ones; Chrome is still owed their acks
  #shown: Captured | null = null; // the last frame sent: input is mapped against it
  #input: { method: string; params: Record<string, unknown> }[] = []; // input still to be sent, oldest first
  #sendingInput = false;
  #reloading = false;
  #closed = false;

  constructor(tab: SearchTab, channel: HandoffChannel, nextSeq: () => number, onError: (error: unknown) => void) {
    this.#tab = tab;
    this.#channel = channel;
    this.#cdp = tab.cdp();
    this.#nextSeq = nextSeq;
    this.#onError = onError;
  }

  async open(maxWidth: number, maxHeight: number): Promise<void> {
    this.#cdp.on('Page.screencastFrame', this.#onFrame);
    this.#unsubscribe = this.#channel.onMessage(this.#onMessage);
    // With several tabs, a background one is not painted and would send no frames.
    await this.#cdp.send('Page.bringToFront');
    await this.#cdp.send('Page.startScreencast', {
      format: 'jpeg',
      quality: 70,
      maxWidth,
      maxHeight,
      everyNthFrame: 1,
    });
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#unsubscribe?.();
    this.#cdp.off('Page.screencastFrame', this.#onFrame);
    // The tab or the browser may already be gone.
    await this.#cdp.send('Page.stopScreencast').catch(() => {});
  }

  readonly #report = (error: unknown): void => {
    if (!this.#closed) this.#onError(error);
  };

  #command(method: string, params?: object): void {
    this.#cdp.send(method, params).catch(this.#report);
  }

  /**
   * Input goes one command at a time. A click that moves focus into the captcha's iframe, a separate
   * process, must have landed before the text that follows it, or the text is lost.
   */
  #dispatch(method: string, params: Record<string, unknown>): void {
    const last = this.#input.at(-1);
    // Only the newest of a run of waiting mouse moves matters, so a slow page cannot build a queue.
    if (params.type === 'mouseMoved' && last?.params.type === 'mouseMoved') last.params = params;
    else this.#input.push({ method, params });
    if (!this.#sendingInput) void this.#sendInput();
  }

  async #sendInput(): Promise<void> {
    this.#sendingInput = true;
    for (let next = this.#input.shift(); next && !this.#closed; next = this.#input.shift()) {
      const { method, params } = next;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, INPUT_TIMEOUT_MS);
        void this.#cdp
          .send(method, params)
          .catch(this.#report)
          .finally(() => {
            clearTimeout(timer);
            resolve();
          });
      });
    }
    this.#sendingInput = false;
  }

  readonly #onFrame = (event: { data: string; metadata: FrameMsg['meta']; sessionId: number }): void => {
    if (this.#closed) return;
    const m = event.metadata;
    const width = jpegWidth(Buffer.from(event.data, 'base64'));
    const frame: Captured = {
      jpegBase64: event.data,
      meta: {
        deviceWidth: m.deviceWidth,
        deviceHeight: m.deviceHeight,
        offsetTop: m.offsetTop,
        pageScaleFactor: m.pageScaleFactor,
        scrollOffsetX: m.scrollOffsetX,
        scrollOffsetY: m.scrollOffsetY,
      },
      scale: width ? width / m.deviceWidth : 1,
      ackId: event.sessionId,
    };
    if (this.#unacked.length < MAX_UNACKED_FRAMES) {
      this.#forward(frame);
    } else {
      if (this.#held?.ackId != null) this.#superseded.push(this.#held.ackId);
      this.#held = frame;
    }
  };

  #forward(frame: Captured): void {
    const seq = this.#nextSeq();
    this.#unacked.push({ seq, ackId: frame.ackId });
    this.#shown = frame;
    this.#channel.send({ type: 'frame', seq, jpegBase64: frame.jpegBase64, meta: frame.meta });
  }

  #ackChrome(ids: (number | null)[]): void {
    for (const sessionId of ids) {
      if (sessionId !== null) this.#command('Page.screencastFrameAck', { sessionId });
    }
  }

  #ack(seq: number): void {
    if (seq === 0) return this.#resend();
    const drawn = this.#unacked.filter((frame) => frame.seq <= seq);
    if (drawn.length === 0) return; // from an earlier hand-off, or already counted
    this.#unacked = this.#unacked.filter((frame) => frame.seq > seq);
    this.#ackChrome([...drawn.map((frame) => frame.ackId), ...this.#superseded.splice(0)]);
    const held = this.#held;
    if (held) {
      this.#held = null;
      this.#forward(held);
    }
  }

  /** A view that has just appeared saw none of the earlier frames, and a still page sends no new one. */
  #resend(): void {
    const newest = this.#held ?? this.#shown;
    if (!newest) return;
    const owed = [...this.#unacked.map((frame) => frame.ackId), ...this.#superseded.splice(0)];
    if (this.#held) owed.push(this.#held.ackId);
    this.#unacked = [];
    this.#held = null;
    this.#ackChrome(owed);
    this.#forward({ ...newest, ackId: null });
  }

  readonly #onMessage = (msg: HandoffClientMsg): void => {
    if (this.#closed) return;
    switch (msg.type) {
      case 'ack':
        return this.#ack(msg.seq);
      case 'mouse':
        return this.#mouse(msg);
      case 'key':
        return this.#key(msg);
      case 'text':
        return this.#dispatch('Input.insertText', { text: msg.text });
      case 'reload':
        void this.#reload().catch(this.#report);
        return;
      case 'open-visible':
        return; // the engine listens for this on the same channel
    }
  };

  #mouse(msg: MouseMsg): void {
    if (!this.#shown) return; // nothing to aim at yet
    const { scale, meta } = this.#shown;
    this.#dispatch('Input.dispatchMouseEvent', {
      type: MOUSE_TYPES[msg.action],
      x: msg.x / scale / meta.pageScaleFactor,
      y: (msg.y / scale - meta.offsetTop) / meta.pageScaleFactor,
      button: msg.button,
      buttons: msg.action === 'up' ? 0 : BUTTON_BITS[msg.button],
      clickCount: msg.clickCount,
      modifiers: msg.modifiers,
      ...(msg.action === 'wheel' ? { deltaX: msg.deltaX ?? 0, deltaY: msg.deltaY ?? 0 } : {}),
    });
  }

  #key(msg: KeyMsg): void {
    // Without the carriage return, Enter neither submits a form nor presses a button.
    const text = msg.action === 'down' ? (msg.text ?? (msg.key === 'Enter' ? '\r' : undefined)) : undefined;
    const virtualKey =
      VIRTUAL_KEYS[msg.key] ?? (/^[a-z0-9]$/i.test(msg.key) ? msg.key.toUpperCase().charCodeAt(0) : undefined);
    this.#dispatch('Input.dispatchKeyEvent', {
      type: msg.action === 'up' ? 'keyUp' : text ? 'keyDown' : 'rawKeyDown',
      key: msg.key,
      code: msg.code,
      modifiers: msg.modifiers,
      ...(virtualKey === undefined ? {} : { windowsVirtualKeyCode: virtualKey, nativeVirtualKeyCode: virtualKey }),
      ...(text ? { text, unmodifiedText: text } : {}),
    });
  }

  async #reload(): Promise<void> {
    if (this.#reloading) return;
    this.#reloading = true;
    try {
      const { frameTree } = await this.#cdp.send('Page.getFrameTree');
      const url = URL.parse(frameTree.frame.url);
      if (!this.#closed && url && reloadable(url)) await this.#tab.navigate(url.href);
    } finally {
      this.#reloading = false;
    }
  }
}

export function createHandoffBridge(options: HandoffBridgeOptions = {}): HandoffBridge {
  const { maxWidth = 1366, maxHeight = 900, onError = () => {} } = options;
  let seq = 0; // never reused, so a late ack cannot count for a newer hand-off
  let current: LiveView | null = null;

  async function stop(): Promise<void> {
    const view = current;
    current = null;
    await view?.close();
  }

  return {
    async start(tab, channel) {
      await stop();
      const view = new LiveView(tab, channel, () => ++seq, onError);
      current = view;
      try {
        await view.open(maxWidth, maxHeight);
      } catch (error) {
        await stop();
        throw error;
      }
    },
    stop,
  };
}
