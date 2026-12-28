import { Result } from "better-result";

import { chunk as chunkItems } from "@stll/concurrency/chunk";

import {
  captureError,
  createErrorCapture,
  detached,
} from "@/api/lib/analytics/capture";
import type { SafeId } from "@/api/lib/branded-types";
import { enqueueDocumentProcessingRun } from "@/api/lib/document-processing-enqueue";
import { afterCommit } from "@/api/lib/idempotency/commit-effects";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import type { CaptureErrorInput } from "@/api/lib/observability/exception-context";
import { withTimeout } from "@/api/lib/with-timeout";

export const DOCUMENT_PROCESSING_HANDOFF_CONCURRENCY = 4;
const DOCUMENT_PROCESSING_HANDOFF_TIMEOUT_MS = 2000;
const DOCUMENT_PROCESSING_HANDOFF_TIMEOUT_LABEL = "document-processing.handoff";

type DocumentProcessingHandoffOptions = {
  captureEnqueueError?: typeof captureError;
  enqueue?: typeof enqueueDocumentProcessingRun;
  runIds: readonly SafeId<"documentProcessingRun">[];
  timeoutMs?: number;
};

/**
 * Best-effort acceleration after extraction runs commit. The repair scan owns
 * eventual delivery; this helper bounds immediate Redis work and captures each
 * failed handoff without rejecting the successful copy operation.
 */
export const handoffCommittedDocumentProcessingRuns = async ({
  captureEnqueueError = captureError,
  enqueue = enqueueDocumentProcessingRun,
  runIds,
  timeoutMs = DOCUMENT_PROCESSING_HANDOFF_TIMEOUT_MS,
}: DocumentProcessingHandoffOptions): Promise<void> => {
  for (const batch of chunkItems(
    runIds,
    DOCUMENT_PROCESSING_HANDOFF_CONCURRENCY,
  )) {
    await Promise.all(
      batch.map(async (runId) => {
        const result = await Result.tryPromise({
          try: async () =>
            await withTimeout(async () => await enqueue(runId), {
              label: DOCUMENT_PROCESSING_HANDOFF_TIMEOUT_LABEL,
              timeoutMs,
            }),
          catch: (cause) => cause,
        });
        if (Result.isError(result)) {
          captureEnqueueError(
            result.error,
            handlerErrorContext("documentProcessing.handoff", { runId }),
          );
        }
      }),
    );
  }
};

type StartDocumentProcessingHandoffOptions = Required<
  Pick<DocumentProcessingHandoffOptions, "enqueue" | "runIds">
> & { context: CaptureErrorInput };

/** Hands over the native extraction runs that the caller's transaction
 *  requested, once it has committed. */
export const handoffDocumentProcessingRunsAfterCommit = ({
  enqueue,
  runIds,
  context,
}: StartDocumentProcessingHandoffOptions): void => {
  afterCommit(() => {
    // recovered-by: documentProcessing.dispatchNativeExtraction
    detached(
      async () =>
        await handoffCommittedDocumentProcessingRuns({ enqueue, runIds }),
      "document-processing.handoff",
      createErrorCapture(context),
    );
  });
};
