import { afterEach, describe, expect, it, vi } from 'vitest';
import { sleep, systemClock } from '../../src/domain/index.js';
import { ManualClock, flushMicrotasks } from '../helpers/clock.js';

describe('sleep', () => {
  it('resolves after the given time on the injected clock', async () => {
    const clock = new ManualClock();
    let done = false;
    const pending = sleep(clock, 50).then(() => (done = true));
    clock.advance(49);
    await flushMicrotasks();
    expect(done).toBe(false);
    clock.advance(1);
    await pending;
    expect(done).toBe(true);
  });

  it('resolves immediately for non-positive delays without scheduling a timer', async () => {
    const clock = new ManualClock();
    await sleep(clock, 0);
    expect(clock.pendingTimers).toBe(0);
  });

  it('rejects with the abort reason and cancels its timer', async () => {
    const clock = new ManualClock();
    const controller = new AbortController();
    const pending = sleep(clock, 50, controller.signal);
    const reason = new Error('stop');
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(clock.pendingTimers).toBe(0);
    await expect(sleep(clock, 50, AbortSignal.abort(reason))).rejects.toBe(reason);
  });
});

describe('systemClock', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('reads Date.now and schedules cancellable timers', () => {
    vi.useFakeTimers({ now: 1_000 });
    expect(systemClock.now()).toBe(1_000);
    const fired: string[] = [];
    systemClock.setTimeout(() => fired.push('a'), 10);
    const cancel = systemClock.setTimeout(() => fired.push('b'), 10);
    cancel();
    vi.advanceTimersByTime(10);
    expect(fired).toEqual(['a']);
  });
});
