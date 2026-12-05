// The WebSocket side: broadcasts status, rows, log lines and hand-off frames, and carries the person's input back
// to the engine's hand-off channel.
import type { HandoffChannel, HandoffClientMsg, WsServerMsg } from '../contracts/index.ts';
import type { WebSocket } from 'ws';

export type LogEntry = Extract<WsServerMsg, { topic: 'log' }>['data'];

const KEPT_LOG_LINES = 200;
const CLIENT_TYPES = new Set(['ack', 'mouse', 'key', 'text', 'reload', 'open-visible']);

export class Hub {
  readonly #clients = new Set<WebSocket>();
  readonly #inputListeners = new Set<(m: HandoffClientMsg) => void>();
  readonly #log: LogEntry[] = [];

  readonly channel: HandoffChannel = {
    send: (msg) => this.broadcast({ topic: 'handoff', data: msg }),
    onMessage: (listener) => {
      this.#inputListeners.add(listener);
      return () => void this.#inputListeners.delete(listener);
    },
  };

  add(client: WebSocket, greeting: WsServerMsg[]): void {
    this.#clients.add(client);
    client.on('close', () => this.#clients.delete(client));
    client.on('error', () => client.terminate());
    client.on('message', (data) => this.#receive(String(data)));
    for (const msg of greeting) this.#sendTo(client, msg);
    for (const data of this.#log) this.#sendTo(client, { topic: 'log', data });
  }

  log(entry: LogEntry): void {
    this.#log.push(entry);
    if (this.#log.length > KEPT_LOG_LINES) this.#log.shift();
    this.broadcast({ topic: 'log', data: entry });
  }

  broadcast(msg: WsServerMsg): void {
    for (const client of this.#clients) this.#sendTo(client, msg);
  }

  close(): void {
    for (const client of this.#clients) client.terminate();
    this.#clients.clear();
  }

  #sendTo(client: WebSocket, msg: WsServerMsg): void {
    if (client.readyState === client.OPEN) client.send(JSON.stringify(msg));
  }

  #receive(text: string): void {
    let msg: { topic?: unknown; data?: HandoffClientMsg };
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    const data = msg?.data;
    if (msg?.topic !== 'handoff' || !data || !CLIENT_TYPES.has(data.type)) return;
    for (const listener of this.#inputListeners) listener(data);
  }
}
