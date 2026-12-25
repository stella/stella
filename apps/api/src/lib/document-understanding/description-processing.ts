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
import { enqueueDocumentDescriptionRun } from "@/api/lib/document-processing-enqueue";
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
import {
  COMPUTER_BUSY_CODE,
  releaseNextDescriptionRun,
} from "@/api/lib/document-understanding/request-description";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";

const RELEASE_FAILED_SINK = failureSink({
  event: "document_description.release_failed",
  expected: [],
});

const DESCRIPTION_FAILURE_CODE = "description_failed";

/**
 * While the action is switched off, a refused run waits this long before it
 * is tried again, without using an attempt: a switch has no reset time.
 */
const SWITCHED_OFF_RETRY_MS = 60 * 60 * 1000;

/**
 * While the file's native extraction or OCR still runs, the run waits this
 * long before it reads the text again, without using an attempt.
 */
const TEXT_PENDING_RETRY_MS = 5 * 60 * 1000;

/**
 * A run that found the member's computer full is handed over again by the
 * next description of theirs that settles. This is how long it waits when
 * none does, as when other AI work holds the computer.
 */
const COMPUTER_BUSY_RETRY_MS = 60 * 1000;

/** Whether a claimed run gave its place on the member's computer back. */
type SettledRun = "place_free" | "waits_for_place";

/** Describe a claimed run's file and settle the run by its outcome. */
const settleClaimedRun = async ({
  claimToken,
  database,
  executeDescription,
  run,
}: {
  claimToken: string;
  database: RootDatabase;
  executeDescription: typeof executeDescriptionRun;
  run: Parameters<typeof completeDocumentProcessingRun>[0]["run"];
}): Promise<Result<SettledRun, unknown>> => {
  const source = await readCurrentDocumentSource({
    database,
    entityId: run.entityId,
    fieldId: run.fieldId,
    organizationId: run.organizationId,
    workspaceId: run.workspaceId,
  });
  const described = await executeDescription({ database, run, source });
  if (Result.isError(described)) {
    return Result.err(described.error);
  }
  const outcome = described.value;
  switch (outcome.type) {
    case "current":
    case "described":
      await completeDocumentProcessingRun({ claimToken, database, run });
      return Result.ok("place_free");
    case "source_superseded":
    case "no_actor":
    case "ai_unavailable":
      await markRunCancelled(database, run.id, claimToken, outcome.type);
      return Result.ok("place_free");
    case "period_exhausted":
      await deferDocumentProcessingAttempt({
        database,
        runId: run.id,
        claimToken,
        errorCode: ACTION_ADMISSION_CODES.periodExhausted,
        now: new Date(),
        until: outcome.until,
      });
      return Result.ok("place_free");
    case "computer_busy": {
      const now = new Date();
      await deferDocumentProcessingAttempt({
        database,
        runId: run.id,
        claimToken,
        errorCode: COMPUTER_BUSY_CODE,
        now,
        until: new Date(now.getTime() + COMPUTER_BUSY_RETRY_MS),
      });
      return Result.ok("waits_for_place");
    }
    case "switched_off": {
      const now = new Date();
      await deferDocumentProcessingAttempt({
        database,
        runId: run.id,
        claimToken,
        errorCode: "feature_disabled",
        now,
        until: new Date(now.getTime() + SWITCHED_OFF_RETRY_MS),
      });
      return Result.ok("place_free");
    }
    case "text_pending": {
      const now = new Date();
      await deferDocumentProcessingAttempt({
        database,
        runId: run.id,
        claimToken,
        errorCode: "text_pending",
        now,
        until: new Date(now.getTime() + TEXT_PENDING_RETRY_MS),
      });
      return Result.ok("place_free");
    }
    default:
      outcome satisfies never;
      return panic("Unhandled description run outcome");
  }
};

/**
 * Describe the file of one queued description run and settle it. Every
 * claimed run rings the description bell once settled, so a request waiting
 * for it reads the record at once; before that, the member's next run that
 * waits for a place on their computer takes the one this run gave back.
 */
export const processDocumentDescriptionRun = async ({
  database,
  runId,
  executeDescription = executeDescriptionRun,
  enqueueRun = enqueueDocumentDescriptionRun,
}: {
  database: RootDatabase;
  runId: SafeId<"documentProcessingRun">;
  executeDescription?: typeof executeDescriptionRun;
  enqueueRun?: typeof enqueueDocumentDescriptionRun;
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
    // Any failure after the claim settles it through the durable retry
    // path, so the run never waits for lease recovery.
    const settled = await Result.tryPromise(
      async () =>
        await settleClaimedRun({
          claimToken,
          database,
          executeDescription,
          run,
        }),
    ).then((attempt) => attempt.andThen((outcome) => outcome));
    if (Result.isError(settled)) {
      await failDocumentProcessingAttempt({
        database,
        runId,
        claimToken,
        errorCode: DESCRIPTION_FAILURE_CODE,
        errorMessage:
          settled.error instanceof Error
            ? settled.error.message
            : DESCRIPTION_FAILURE_CODE,
        now: new Date(),
      });
    }
    if (settled.unwrapOr("place_free") === "place_free") {
      // Lost, the hand-over is made up for by the run's own retry time.
      const released = await Result.tryPromise(async () => {
        const next = await releaseNextDescriptionRun({
          database,
          now: new Date(),
          organizationId: run.organizationId,
          requestedBy: run.requestedBy,
        });
        if (next !== null) {
          await enqueueRun(next);
        }
      });
      if (Result.isError(released)) {
        observeFailure(released.error, {
          sink: RELEASE_FAILED_SINK,
          ctx: { runId },
        });
      }
    }
  } finally {
    descriptionRunBell().ring(runId);
  }
};
