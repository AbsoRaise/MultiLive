import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { scheduleTunnelReminders } from './tunnel-reminders.ts';

const minute = 60_000;
beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it('notifies at ten minutes and each minute from five through one', () => {
  const notify = vi.fn();
  const stop = scheduleTunnelReminders(Date.now() + 60 * minute, notify);
  vi.advanceTimersByTime(50 * minute - 1);
  expect(notify).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(notify.mock.calls).toEqual([[10]]);
  vi.advanceTimersByTime(4 * minute);
  expect(notify.mock.calls).toEqual([[10]]);
  vi.advanceTimersByTime(6 * minute);
  expect(notify.mock.calls).toEqual([[10], [5], [4], [3], [2], [1]]);
  stop();
});

it('catches up once after delayed startup and stops all further reminders on cleanup', () => {
  const notify = vi.fn();
  const stop = scheduleTunnelReminders(Date.now() + 3.5 * minute, notify);
  expect(notify.mock.calls).toEqual([[4]]);
  vi.advanceTimersByTime(0.5 * minute);
  expect(notify.mock.calls).toEqual([[4], [3]]);
  stop();
  vi.advanceTimersByTime(5 * minute);
  expect(notify).toHaveBeenCalledTimes(2);
});

it('does not announce expired time or emit all missed reminders after a clock jump', () => {
  const notify = vi.fn();
  const now = Date.now();
  const stop = scheduleTunnelReminders(now + 10 * minute, notify);
  vi.setSystemTime(now + 20 * minute);
  vi.advanceTimersByTime(5 * minute);
  expect(notify.mock.calls).toEqual([[10]]);
  stop();
});
