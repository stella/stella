/** Runs at most `limit` jobs at once, in the order they came. */
export const createSlots = (limit: number) => {
  let free = limit;
  const waiting: PromiseWithResolvers<null>[] = [];
  return async <T>(job: () => Promise<T>): Promise<T> => {
    if (free === 0) {
      const turn = Promise.withResolvers<null>();
      waiting.push(turn);
      await turn.promise;
    } else {
      free -= 1;
    }
    return await job().finally(() => {
      const next = waiting.shift();
      if (next === undefined) {
        free += 1;
      } else {
        next.resolve(null);
      }
    });
  };
};
