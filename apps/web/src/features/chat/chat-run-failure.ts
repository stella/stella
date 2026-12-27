import { EventType } from "@tanstack/ai";
import type { StreamChunk } from "@tanstack/ai";

/**
 * Which of the runs a page follows, one after another, ended in an error of
 * its own. Read from the connection: the SDK reports a lost connection as a
 * run error too.
 */
export const createRunFailures = <TRun extends symbol>(
  currentRun: () => TRun,
) => {
  let failedRun: TRun | null = null;
  return {
    currentRunFailed: () => failedRun === currentRun(),
    /**
     * Watch the stream of `run`.
     *
     * @yields Every event of `source`, unchanged.
     */
    async *observe(
      source: AsyncIterable<StreamChunk>,
      run: TRun,
    ): AsyncIterable<StreamChunk> {
      for await (const chunk of source) {
        // A replaced run's stream can still be ending.
        if (chunk.type === EventType.RUN_ERROR && run === currentRun()) {
          failedRun = run;
        }
        yield chunk;
      }
    },
  };
};
