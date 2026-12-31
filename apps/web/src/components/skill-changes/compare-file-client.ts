import { TaggedError } from "better-result";

import type {
  CompareFileRequest,
  CompareFileResponse,
} from "./compare-file-protocol";
import { type ComparedRun, compareFile } from "./compare-file.logic";

export class FileComparisonError extends TaggedError("FileComparisonError")<{
  message: string;
  cause?: unknown;
}> {}

/** Shorter texts are compared at once: a worker would only take longer. */
const MAX_INLINE_CHARS = 10_000;

export const fitsInlineComparison = (chars: number) =>
  chars <= MAX_INLINE_CHARS;

type Waiting = {
  reject: (error: FileComparisonError) => void;
  resolve: (runs: ComparedRun[]) => void;
};

type Comparer = { waiting: Map<number, Waiting>; worker: Worker };

let comparer: Comparer | null = null;
let nextRequestId = 0;

/** One worker for the page, started with the first long file. */
const getComparer = (): Comparer => {
  if (comparer !== null) {
    return comparer;
  }
  const waiting = new Map<number, Waiting>();
  const worker = new Worker(
    new URL("../../workers/compare-file-worker.ts", import.meta.url),
    { type: "module" },
  );
  worker.addEventListener(
    "message",
    ({ data }: MessageEvent<CompareFileResponse>) => {
      const request = waiting.get(data.requestId);
      waiting.delete(data.requestId);
      if (data.status === "success") {
        request?.resolve(data.runs);
      } else {
        request?.reject(new FileComparisonError({ message: data.message }));
      }
    },
  );
  worker.addEventListener("error", (event) => {
    const cause: unknown = event.error;
    worker.terminate();
    comparer = null;
    for (const { reject } of waiting.values()) {
      reject(
        new FileComparisonError({
          message: "The file comparison worker failed",
          cause,
        }),
      );
    }
  });
  comparer = { waiting, worker };
  return comparer;
};

/** Compare two versions of a file without holding the page up. */
export const compareFileInBackground = async ({
  after,
  before,
}: Omit<CompareFileRequest, "requestId">): Promise<ComparedRun[]> => {
  if (fitsInlineComparison(after.length + before.length)) {
    return compareFile(before, after);
  }
  const { waiting, worker } = getComparer();
  nextRequestId += 1;
  const requestId = nextRequestId;
  const { promise, reject, resolve } = Promise.withResolvers<ComparedRun[]>();
  waiting.set(requestId, { reject, resolve });
  worker.postMessage(
    { after, before, requestId } satisfies CompareFileRequest,
    [],
  );
  return await promise;
};
