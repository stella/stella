/**
 * Runs the callback once after the delay; the returned function cancels it.
 * Code that takes one as an input lets a test run the timer when it is ready
 * instead of racing the wall clock. Scripts that run before an install import
 * this module by path, so it has no dependencies.
 */
export type ScheduleTimeout = (
  callback: () => void,
  delayMs: number,
) => () => void;

export const scheduleTimeout: ScheduleTimeout = (callback, delayMs) => {
  const timer = setTimeout(callback, delayMs);
  return () => clearTimeout(timer);
};
