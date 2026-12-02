import { captureError } from "@/api/lib/analytics/capture";
import { BullMqWorker } from "@/api/lib/bullmq-queue";
import type { BullMqWorkerContext } from "@/api/lib/bullmq-queue";
import {
  DOCUMENT_DESCRIPTION_QUEUE_NAME,
  type DocumentProcessingJobData,
} from "@/api/lib/document-processing-enqueue";
import { errorTag } from "@/api/lib/errors/utils";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { logger } from "@/api/lib/observability/logger";
import { createQueueWorkerErrorLogger } from "@/api/lib/queue-worker-error-log";
import { createBullMqConnection } from "@/api/lib/redis-client";

/** Descriptions are one model call each; a few at a time keep the flex tier busy. */
const DOCUMENT_DESCRIPTION_WORKER_CONCURRENCY = 4;

/**
 * Takes the description runs the document processing worker never claims:
 * each calls a model as the member who asked, which only the API can.
 */
export const initDocumentDescriptionWorker = ({ db }: BullMqWorkerContext) => {
  const worker = new BullMqWorker<DocumentProcessingJobData>(
    DOCUMENT_DESCRIPTION_QUEUE_NAME,
    async ({ data }) => {
      const { processDocumentDescriptionRun } =
        await import("@/api/lib/document-understanding/description-processing");
      await processDocumentDescriptionRun({ database: db, runId: data.runId });
    },
    {
      connection: createBullMqConnection({
        storeClass: "durable-coordination",
      }),
      concurrency: DOCUMENT_DESCRIPTION_WORKER_CONCURRENCY,
    },
  );

  worker.on("failed", (job, error) => {
    captureError(
      error,
      handlerErrorContext("lib.initDocumentDescriptionWorker", {
        runId: job?.data.runId ?? "",
      }),
    );
    logger.error("document_description.failed", {
      "error.type": errorTag(error),
      "run.id": job?.data.runId ?? "",
    });
  });
  worker.on(
    "error",
    createQueueWorkerErrorLogger("document_description.worker_error"),
  );

  logger.info("document_description.worker_started", {
    concurrency: String(DOCUMENT_DESCRIPTION_WORKER_CONCURRENCY),
  });

  return {
    queues: [DOCUMENT_DESCRIPTION_QUEUE_NAME] as const,
    close: async (): Promise<void> => {
      await worker.close();
    },
  };
};
