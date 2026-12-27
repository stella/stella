// Bound retained request state to five full default queues per API process.
const PROCESS_WAIT_LIMIT = 500;

type Turn = (value: undefined) => void;
type Line = { running: number; waiting: Set<Turn>; queue: Set<Turn> };
type JoinOptions = { slot: string; limit: number; lineLength: number };

export const createPublicReadLines = () => {
  const callers = new Map<string, Line>();
  const drain = new AbortController();
  const waiting = new Set<Turn>();

  const join = ({ slot, limit, lineLength }: JoinOptions) => {
    const line = callers.get(slot) ?? {
      running: 0,
      waiting: new Set<Turn>(),
      queue: new Set<Turn>(),
    };
    const queued = line.running + line.queue.size >= limit;
    const start = Promise.withResolvers<undefined>();
    const turn = start.resolve;
    const countWait = () => {
      if (waiting.has(turn)) {
        return true;
      }
      if (
        line.waiting.size >= lineLength ||
        waiting.size >= PROCESS_WAIT_LIMIT
      ) {
        return false;
      }
      line.waiting.add(turn);
      waiting.add(turn);
      return true;
    };
    const uncount = () => {
      line.waiting.delete(turn);
      waiting.delete(turn);
    };
    if (drain.signal.aborted || (queued && !countWait())) {
      return undefined;
    }
    callers.set(slot, line);
    line.queue.add(turn);

    // Start acquisitions in arrival order, one per free slot. Store rank
    // orders waiters, but each lease runs immediately, so answers can reorder.
    const advance = () => {
      let free = limit - line.running;
      for (const startTurn of line.queue) {
        if (free-- <= 0) {
          break;
        }
        startTurn(undefined);
      }
      if (!line.running && !line.queue.size) {
        callers.delete(slot);
      }
    };
    return {
      queued,
      start: start.promise,
      countWait,
      uncount,
      finish: (running: boolean) => {
        uncount();
        line.queue.delete(turn);
        if (running) {
          line.running++;
        }
        advance();
      },
      release: () => {
        line.running--;
        advance();
      },
    };
  };
  return { join, drain };
};

let processLines: ReturnType<typeof createPublicReadLines> | undefined;
export const getPublicReadLines = () =>
  (processLines ??= createPublicReadLines());
