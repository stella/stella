/**
 * The description worker's handling of one `description` processing run:
 * claim it (only that kind), describe the file, and settle the run. It runs
 * in the API's background workers, beside the member's AI actions; the
 * document processing worker never claims a description run.
 */
import { panic, Result } from "better-result";

import { ACTION_ADMISSION_CODES } from "@stll/api-contract/action-admission";

import type { RootDatabase } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { DOCUMENT_DESCRIPTION_WORKER_KINDS } from "@/api/lib/document-processing-contract";
import {
  completeDocumentProcessingRun,
  markRunCancelled,
  readCurrentDocumentSource,
} from "@/api/lib/document-processing-queue";
import {
  claimDocumentProcessingAttempt,
  deferDocumentProcessingAttempt,
  failDocumentProcessingAttempt,
} from "@/api/lib/document-processing-retry";
import { descriptionRunBell } from "@/api/lib/document-understanding/description-bell";
import { executeDescriptionRun } from "@/api/lib/document-understanding/description-run";

const DESCRIPTION_FAILURE_CODE = "description_failed";

/**
 * Describe the file of one queued description run and settle it. Every
 * claimed run rings the description bell once settled, so a request waiting
 * for it reads the record at once.
 */
export const processDocumentDescriptionRun = async ({
  database,
  runId,
  executeDescription = executeDescriptionRun,
}: {
  database: RootDatabase;
  runId: SafeId<"documentProcessingRun">;
  executeDescription?: typeof executeDescriptionRun;
}): Promise<void> => {
  const claimToken = Bun.randomUUIDv7();
  const run = await withAggregateTransaction(
    database,
    async (tx) =>
      await claimDocumentProcessingAttempt({
        database: tx,
        runId,
        claimToken,
        now: new Date(),
        kinds: DOCUMENT_DESCRIPTION_WORKER_KINDS,
      }),
  );
  if (!run) {
    return;
  }
  try {
    const source = await readCurrentDocumentSource({
      database,
      entityId: run.entityId,
      fieldId: run.fieldId,
      organizationId: run.organizationId,
      workspaceId: run.workspaceId,
    });
    const described = await Result.tryPromise(
      async () => await executeDescription({ database, run, source }),
    ).then((attempt) => attempt.andThen((outcome) => outcome));
    if (Result.isError(described)) {
      // A failed generation retries like any other failed attempt.
      await failDocumentProcessingAttempt({
        database,
        runId,
        claimToken,
        errorCode: DESCRIPTION_FAILURE_CODE,
        errorMessage:
          described.error instanceof Error
            ? described.error.message
            : DESCRIPTION_FAILURE_CODE,
        now: new Date(),
      });
      return;
    }
    const outcome = described.value;
    switch (outcome.type) {
      case "current":
      case "described":
        await completeDocumentProcessingRun({ claimToken, database, run });
        return;
      case "source_superseded":
      case "no_actor":
      case "ai_unavailable":
        await markRunCancelled(database, runId, claimToken, outcome.type);
        return;
      case "period_exhausted":
        await deferDocumentProcessingAttempt({
          database,
          runId,
          claimToken,
          errorCode: ACTION_ADMISSION_CODES.periodExhausted,
          now: new Date(),
          until: outcome.until,
        });
        return;
      default:
        outcome satisfies never;
        return panic("Unhandled description run outcome");
    }
  } finally {
    descriptionRunBell().ring(runId);
  }
};
