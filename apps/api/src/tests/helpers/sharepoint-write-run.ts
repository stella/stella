import { panic } from "better-result";
/**
 * Carries a write to SharePoint through as a member sees it: the request that
 * starts it, then its worker, against a test database. The answer has the
 * shape of a request that waited, so a test reads one result.
 */
import { spyOn } from "bun:test";
import { asc, eq } from "drizzle-orm";

import {
  SHAREPOINT_WRITE_RUN_KIND,
  SHAREPOINT_WRITE_RUN_STATUS,
} from "@stll/api-contract/sharepoint";

import { auditLogs, sharepointWriteRuns } from "@/api/db/schema";
import { readDocumentLink } from "@/api/handlers/sharepoint/file-links";
import { documentLinkView } from "@/api/handlers/sharepoint/links/link-view";
import * as writeRunQueue from "@/api/handlers/sharepoint/write-runs/run-queue";
import {
  sharepointWriteRunActor,
  sharepointWriteRunQueue,
} from "@/api/handlers/sharepoint/write-runs/run-queue";
import { HttpStatusResponse } from "@/api/http/status";
import type { SafeId } from "@/api/lib/branded-types";
import { committedEnqueue } from "@/api/tests/helpers/committed-enqueue";
import { testModelAdmission } from "@/api/tests/helpers/model-dispatch-admission";
import {
  applicationRoleDatabase,
  testTransaction,
} from "@/api/tests/helpers/test-transaction";
import type { TestDatabase } from "@/api/tests/security/test-utils";

/**
 * Keeps started runs out of the job queue; the test carries them out itself.
 * Restore it with `mockRestore`.
 */
export const holdSharepointWriteHandoff = () =>
  spyOn(writeRunQueue, "handoffCommittedSharepointWriteRun").mockImplementation(
    committedEnqueue(
      "handoffCommittedSharepointWriteRun",
      async () => await Promise.resolve(),
    ),
  );

export type WriteRunOwner = {
  testDb: TestDatabase;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  userId: SafeId<"user">;
};

export const readWriteRun = async (
  { testDb }: Pick<WriteRunOwner, "testDb">,
  runId: SafeId<"sharepointWriteRun">,
) =>
  (
    await testDb
      .select()
      .from(sharepointWriteRuns)
      .where(eq(sharepointWriteRuns.id, runId))
  ).at(0) ?? panic("The SharePoint write run is gone", { runId });

export const carryOutWriteRun = async (
  { testDb, ...owner }: WriteRunOwner,
  runId: SafeId<"sharepointWriteRun">,
  signal: AbortSignal = new AbortController().signal,
): Promise<void> => {
  await sharepointWriteRunQueue.processRun({
    admission: testModelAdmission(owner.organizationId),
    actor: sharepointWriteRunActor(
      { ...owner, runId },
      applicationRoleDatabase(testDb),
    ),
    signal,
  });
};

type StartedWrite = { run: { id: SafeId<"sharepointWriteRun"> } };

/** The answer of a start that ran, not of one that was refused or repeated. */
export const startedWrite = (
  answer: StartedWrite | HttpStatusResponse | Response,
): StartedWrite =>
  answer instanceof HttpStatusResponse || answer instanceof Response
    ? panic("The write was not started", { answer })
    : answer;

/** The body of an answer repeated from the first request's receipt. */
export const replayedWrite = async (answer: unknown): Promise<unknown> =>
  answer instanceof Response &&
  answer.headers.get("Idempotency-Replayed") === "true"
    ? await answer.json()
    : panic("The answer was not repeated", { answer });

/** The runs recorded for a document, oldest first. */
export const writeRunIdsOf = async (
  { testDb }: Pick<WriteRunOwner, "testDb">,
  entityId: SafeId<"entity">,
) =>
  (
    await testDb
      .select({ id: sharepointWriteRuns.id })
      .from(sharepointWriteRuns)
      .where(eq(sharepointWriteRuns.entityId, entityId))
      .orderBy(asc(sharepointWriteRuns.createdAt), asc(sharepointWriteRuns.id))
  ).map(({ id }) => id);

/** What the tests read of an audit event. */
export type WriteRunAuditEvent = {
  metadata?: { operation?: unknown } | null | undefined;
};

type FinishWriteOptions = {
  owner: WriteRunOwner;
  /** Receives what the run recorded in the audit log. */
  onAudit?: (events: WriteRunAuditEvent[]) => void;
  signal?: AbortSignal;
};

/** The answer of a started write once its run has ended. */
export const finishSharepointWrite = async (
  started: StartedWrite | HttpStatusResponse,
  { owner, onAudit, signal }: FinishWriteOptions,
) => {
  if (started instanceof HttpStatusResponse) {
    return started;
  }
  const { id } = started.run;
  await carryOutWriteRun(owner, id, signal);
  onAudit?.(
    await owner.testDb
      .select({
        action: auditLogs.action,
        resourceType: auditLogs.resourceType,
        resourceId: auditLogs.resourceId,
        workspaceId: auditLogs.workspaceId,
        metadata: auditLogs.metadata,
      })
      .from(auditLogs)
      .where(eq(auditLogs.runId, id))
      .orderBy(asc(auditLogs.createdAt), asc(auditLogs.id)),
  );
  const run = await readWriteRun(owner, id);
  const { status } = run;
  switch (status) {
    case SHAREPOINT_WRITE_RUN_STATUS.completed: {
      const found = await owner.testDb.transaction(
        async (tx) =>
          await readDocumentLink(testTransaction(tx), {
            workspaceId: owner.workspaceId,
            entityId: run.entityId,
          }),
      );
      const link = found === null ? null : documentLinkView(found);
      return run.kind === SHAREPOINT_WRITE_RUN_KIND.create
        ? { link }
        : { result: run.outcome, link };
    }
    case SHAREPOINT_WRITE_RUN_STATUS.refused:
      return new HttpStatusResponse(
        run.errorHttpCode ?? panic("A refused run has its status"),
        {
          code: run.errorCode,
          message: run.errorMessage,
          hint: run.errorHint,
        },
      );
    case SHAREPOINT_WRITE_RUN_STATUS.unknown:
      return { unknown: true } as const;
    case SHAREPOINT_WRITE_RUN_STATUS.queued:
    case SHAREPOINT_WRITE_RUN_STATUS.running:
      return panic("The SharePoint write run did not end", { status });
    default:
      status satisfies never;
      return panic("Unhandled SharePoint write run status");
  }
};
