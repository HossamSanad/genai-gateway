import { GatewayProtocolError } from './errors.js';

export interface SseEvent {
  /** The `event` field, `message` when absent. */
  event: string;
  data: string;
  id: string | undefined;
}

/** Larger than any chat chunk the gateway sends; bounds memory if a peer never ends an event. */
export const DEFAULT_MAX_EVENT_CHARS = 1 << 20;

const LINE_BREAK = /[\r\n]/g;

/**
 * Incremental Server-Sent Events parser (WHATWG HTML, "Event stream interpretation") over bytes.
 * Chunks may split a UTF-8 sequence or a `\r\n` anywhere. `\n`, `\r\n` and `\r` line endings,
 * multi-line `data`, comments and `event`/`id` fields are handled. Unlike a browser, a final event
 * without a trailing blank line is still dispatched at the end of input, like the gateway's parser.
 */
export class SseParser {
  readonly #decoder = new TextDecoder();
  readonly #maxEventChars: number;
  #buffer = '';
  #data: string[] = [];
  #dataChars = 0;
  #event = '';
  #lastId: string | undefined;

  constructor(maxEventChars = DEFAULT_MAX_EVENT_CHARS) {
    this.#maxEventChars = maxEventChars;
  }

  push(chunk: Uint8Array): SseEvent[] {
    return this.#feed(this.#decoder.decode(chunk, { stream: true }), false);
  }

  /** Flushes the decoder and dispatches a pending event. */
  end(): SseEvent[] {
    return this.#feed(this.#decoder.decode(), true);
  }

  #feed(text: string, final: boolean): SseEvent[] {
    const events: SseEvent[] = [];
    const buffer = this.#buffer + text;
    let start = 0;
    // The carried-over text holds no line break, except possibly a trailing `\r`: don't rescan it.
    LINE_BREAK.lastIndex = Math.max(0, this.#buffer.length - 1);
    for (let match = LINE_BREAK.exec(buffer); match; match = LINE_BREAK.exec(buffer)) {
      const at = match.index;
      // A trailing `\r` may be the first half of a `\r\n` that the next chunk completes.
      if (buffer[at] === '\r' && at === buffer.length - 1 && !final) break;
      this.#line(buffer.slice(start, at), events);
      start = buffer[at] === '\r' && buffer[at + 1] === '\n' ? at + 2 : at + 1;
      LINE_BREAK.lastIndex = start;
    }
    this.#buffer = buffer.slice(start);
    if (final) {
      if (this.#buffer.length > 0) this.#line(this.#buffer, events);
      this.#buffer = '';
      this.#dispatch(events);
    } else if (this.#buffer.length + this.#dataChars > this.#maxEventChars) {
      throw new GatewayProtocolError(
        `A stream event exceeded ${this.#maxEventChars} characters without ending.`,
      );
    }
    return events;
  }

  #line(line: string, events: SseEvent[]): void {
    if (line === '') {
      this.#dispatch(events);
      return;
    }
    if (line.startsWith(':')) return;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    switch (field) {
      case 'data':
        this.#data.push(value);
        this.#dataChars += value.length + 1;
        break;
      case 'event':
        this.#event = value;
        break;
      case 'id':
        if (!value.includes('\0')) this.#lastId = value;
        break;
      // `retry` and unknown fields are ignored.
    }
  }

  #dispatch(events: SseEvent[]): void {
    if (this.#data.length > 0) {
      events.push({
        event: this.#event === '' ? 'message' : this.#event,
        data: this.#data.join('\n'),
        id: this.#lastId,
      });
    }
    this.#data = [];
    this.#dataChars = 0;
    this.#event = '';
  }
}
