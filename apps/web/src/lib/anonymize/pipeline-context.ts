export const createPipelineContextRunner = () => {
  let pipelineQueue: Promise<void> = Promise.resolve();

  return async <T>(task: () => Promise<T>): Promise<T> => {
    // The queue never rejects, so the next task waits only for its turn.
    const run = pipelineQueue.then(task);
    pipelineQueue = Promise.allSettled([run]).then(() => undefined);
    return await run;
  };
};
