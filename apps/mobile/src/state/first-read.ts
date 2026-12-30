/**
 * A read that starts the first time it is asked for and is handed out again
 * after that. A part of a screen that is still waiting can be thrown away and
 * rendered afresh; a read it started itself then starts again with it, and
 * one more wait begins. Keep the read in something already on the screen,
 * above the boundary that waits, and pass it down.
 */
export const firstRead = <T>(start: () => Promise<T>): (() => Promise<T>) => {
  let started: Promise<T> | undefined;
  return async () => await (started ??= start());
};
