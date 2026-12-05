import type { SearchTab } from './browser.ts';

export type AttentionReason = 'captcha' | 'consent' | 'unexpected-page';
export type AttentionOutcome = 'resolved' | 'timeout' | 'stopped';

/** Implemented by the engine, used by workers. */
export interface AttentionBroker {
  request(tab: SearchTab, reason: AttentionReason, signal: AbortSignal): Promise<AttentionOutcome>;
}

/** WP8, server side. */
export interface HandoffBridge {
  start(tab: SearchTab, channel: HandoffChannel): Promise<void>; // screencast on, input forwarding on
  stop(): Promise<void>;
}

export interface HandoffChannel {
  send(msg: HandoffServerMsg): void;
  onMessage(l: (m: HandoffClientMsg) => void): () => void;
}

// WebSocket messages (topic 'handoff')
export type HandoffServerMsg =
  | {
      type: 'frame';
      seq: number;
      jpegBase64: string;
      meta: {
        deviceWidth: number;
        deviceHeight: number;
        offsetTop: number;
        pageScaleFactor: number;
        scrollOffsetX: number;
        scrollOffsetY: number;
      };
    }
  | { type: 'ended'; outcome: AttentionOutcome };

// x, y are in frame pixels; the bridge maps them to CSS pixels using the last frame's meta.
// An ack counts for its frame and every earlier one. seq 0 (frames start at 1) asks for the newest frame again.
export type HandoffClientMsg =
  | { type: 'ack'; seq: number }
  | {
      type: 'mouse';
      action: 'move' | 'down' | 'up' | 'wheel';
      x: number;
      y: number;
      button: 'left' | 'middle' | 'right' | 'none';
      clickCount: number;
      deltaX?: number;
      deltaY?: number;
      modifiers: number;
    }
  | { type: 'key'; action: 'down' | 'up'; key: string; code: string; text?: string; modifiers: number }
  | { type: 'text'; text: string }
  | { type: 'reload' }
  | { type: 'open-visible' };

/** WP8, client side: the UI page's end of the channel, the mirror of HandoffChannel. */
export interface HandoffViewChannel {
  send(msg: HandoffClientMsg): void;
  onMessage(l: (m: HandoffServerMsg) => void): () => void;
}

/** `mountHandoffView` of ui/handoff-view.js. Returns the function that unmounts the view. */
export type MountHandoffView = (canvas: HTMLCanvasElement, channel: HandoffViewChannel) => () => void;
