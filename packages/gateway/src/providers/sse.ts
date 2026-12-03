import { UpstreamError } from '../errors.js';

/** One dispatched server-sent event. `event` defaults to `message`, as in the HTML spec. */
export interface SseEvent {
  event: string;
  data: string;
  id?: string;
}

export interface SseParserOptions {
  /**
   * Upper bound on a single pending event (its unfinished line plus its accumulated `data`), in
   * UTF-16 code units of decoded text. Exceeding it fails the stream instead of buffering an
   * unbounded amount of upstream output.
   */
  maxEventSize: number;
  /** Prefix for error messages, e.g. `openai-compatible "openai"`. */
  label: string;
}

export const DEFAULT_MAX_SSE_EVENT_SIZE = 1024 * 1024;

const LINE_BREAK = /[\r\n]/g;

/**
 * Incremental `text/event-stream` parser (WHATWG HTML §9.2.6) over raw bytes. Chunk boundaries
 * may fall anywhere: inside a multi-byte UTF-8 sequence (handled by the streaming decoder),
 * inside a `\r\n` pair (handled by remembering a trailing `\r`), or inside a field.
 */
export class SseParser {
  private readonly decoder = new TextDecoder('utf-8');
  private line = '';
  private data: string[] = [];
  private dataSize = 0;
  private eventType = '';
  private lastEventId: string | undefined;
  /** The previous chunk ended in `\r`; a leading `\n` in the next chunk belongs to it. */
  private pendingCr = false;

  constructor(private readonly options: SseParserOptions) {}

  /** Feeds raw bytes; returns the events completed by them. */
  push(bytes: Uint8Array): SseEvent[] {
    return this.feed(this.decoder.decode(bytes, { stream: true }));
  }

  /**
   * Signals end of input. Unlike the browser algorithm, a final event that is not followed by a
   * blank line is still dispatched: several upstreams close the stream right after the last
   * `data:` line.
   */
  end(): SseEvent[] {
    const events = this.feed(this.decoder.decode());
    if (this.line.length > 0) {
      const line = this.line;
      this.line = '';
      this.processLine(line, events);
    }
    this.dispatch(events);
    return events;
  }

  private feed(text: string): SseEvent[] {
    const events: SseEvent[] = [];
    // A chunk holding only part of a UTF-8 sequence decodes to ''; it must not clear pendingCr.
    if (text.length === 0) return events;
    let start = 0;
    if (this.pendingCr) {
      this.pendingCr = false;
      if (text.startsWith('\n')) start = 1;
    }
    LINE_BREAK.lastIndex = start;
    for (let match = LINE_BREAK.exec(text); match; match = LINE_BREAK.exec(text)) {
      const end = match.index;
      const line = this.line + text.slice(start, end);
      this.line = '';
      start = end + 1;
      if (text[end] === '\r') {
        if (start === text.length) this.pendingCr = true;
        else if (text[start] === '\n') start += 1;
        LINE_BREAK.lastIndex = start;
      }
      this.checkSize(line.length);
      this.processLine(line, events);
    }
    if (start < text.length) {
      this.line += text.slice(start);
      this.checkSize(this.line.length);
    }
    return events;
  }

  private processLine(line: string, events: SseEvent[]): void {
    if (line.length === 0) {
      this.dispatch(events);
      return;
    }
    if (line.startsWith(':')) return;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    switch (field) {
      case 'data':
        this.data.push(value);
        this.dataSize += value.length + 1;
        this.checkSize(0);
        return;
      case 'event':
        this.eventType = value;
        return;
      case 'id':
        if (!value.includes('\0')) this.lastEventId = value;
        return;
      default:
        // `retry` and unknown fields carry nothing an adapter needs.
        return;
    }
  }

  private dispatch(events: SseEvent[]): void {
    if (this.data.length > 0) {
      events.push({
        event: this.eventType === '' ? 'message' : this.eventType,
        data: this.data.join('\n'),
        ...(this.lastEventId === undefined ? {} : { id: this.lastEventId }),
      });
    }
    this.data = [];
    this.dataSize = 0;
    this.eventType = '';
  }

  private checkSize(pendingLine: number): void {
    if (pendingLine + this.dataSize > this.options.maxEventSize) {
      throw new UpstreamError(
        'server',
        `${this.options.label}: SSE event exceeds ${this.options.maxEventSize} characters`,
      );
    }
  }
}
