import type { Timer } from "@/connection/deadline";

/** A clock that a test moves; what waits on it fires in `advance`. */
export const manualTimer = () => {
  let now = 0;
  const waiting = new Map<symbol, { at: number; fire: () => void }>();
  const timer: Timer = (ms, fire) => {
    const id = Symbol("timer");
    waiting.set(id, { at: now + ms, fire });
    return () => {
      waiting.delete(id);
    };
  };
  return {
    timer,
    advance: (to: number) => {
      now = to;
      for (const [id, { at, fire }] of waiting) {
        if (at <= now) {
          waiting.delete(id);
          fire();
        }
      }
    },
  };
};
