import type { Clock } from '../../src/index.js';

interface Timer {
  id: number;
  at: number;
  ms: number;
  callback: () => void;
}

/**
 * A clock that only moves when told to; timers fire synchronously inside `advance`. It satisfies
 * both the SDK's and the gateway's `Clock`, so one instance can drive both sides of a test.
 */
export class ManualClock implements Clock {
  private current: number;
  private timers: Timer[] = [];
  private nextId = 0;

  constructor(start = Date.UTC(2026, 0, 15, 12, 0, 0)) {
    this.current = start;
  }

  now(): number {
    return this.current;
  }

  setTimeout(callback: () => void, ms: number): () => void {
    const timer = { id: this.nextId++, at: this.current + Math.max(0, ms), ms, callback };
    this.timers.push(timer);
    return () => {
      this.timers = this.timers.filter((t) => t.id !== timer.id);
    };
  }

  /** Durations of the pending timers, in scheduling order. */
  get pending(): number[] {
    return this.timers.map((t) => t.ms);
  }

  advance(ms: number): void {
    const target = this.current + ms;
    for (;;) {
      const due = this.timers
        .filter((t) => t.at <= target)
        .sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      this.timers = this.timers.filter((t) => t.id !== due.id);
      this.current = due.at;
      due.callback();
    }
    this.current = target;
  }
}
