/** The one stream method `writeChunks` uses; `process.stdout` and `process.stderr` fit it. */
export type ChunkTarget = {
  write: (
    chunk: Uint8Array,
    callback?: (error?: Error | null) => void,
  ) => boolean;
};

/**
 * Writes buffered chunks to a stream and resolves once the stream has
 * accepted the last one, so a caller can exit without truncating the output.
 */
export const writeChunks = async (
  target: ChunkTarget,
  chunks: readonly Uint8Array[],
): Promise<void> => {
  const last = chunks.at(-1);
  if (last === undefined) {
    return;
  }
  for (const chunk of chunks.slice(0, -1)) {
    target.write(chunk);
  }
  await new Promise<void>((resolve, reject) => {
    target.write(last, (error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
};
