import { panic } from "better-result";

import {
  SHAREPOINT_WRITE_RUN_KIND,
  SHAREPOINT_WRITE_RUN_OUTCOME,
  SHAREPOINT_WRITE_RUN_STATUS,
} from "@stll/api-contract/sharepoint";

import {
  entities,
  sharepointFileLinks,
  sharepointWriteRuns,
} from "@/api/db/schema";
import { createSafeDb, markRlsDatabase } from "@/api/db/scoped";
import getSharepointWriteRun from "@/api/handlers/sharepoint/write-runs/get";
import { HttpStatusResponse } from "@/api/http/status";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  queryCountLogger,
  runWithMeasuredQueryCounter,
} from "@/api/lib/db-query-counter";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import {
  type TestDatabase,
  withQueryLogger,
} from "@/api/tests/security/test-utils";

type SeedWriteRunsOptions = {
  organizationId: SafeId<"organization">;
  size: number;
  /** Who started every run. */
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace">;
};

/**
 * `size` linked documents of one matter, each with one ended write its member
 * started. The runs come back in the order of their documents.
 */
export const seedSharepointWriteRuns = async (
  database: TestDatabase,
  { organizationId, size, userId, workspaceId }: SeedWriteRunsOptions,
) => {
  const documents = Array.from({ length: size }, (_, index) => ({
    entityId: createSafeId<"entity">(),
    itemId: `01ITEM${String(index).padStart(6, "0")}`,
    runId: createSafeId<"sharepointWriteRun">(),
  }));
  await database.insert(entities).values(
    documents.map(({ entityId }) => ({
      id: entityId,
      workspaceId,
      kind: "document" as const,
      name: "Linked document",
    })),
  );
  await database.insert(sharepointFileLinks).values(
    documents.map(({ entityId, itemId }) => ({
      id: createSafeId<"sharepointFileLink">(),
      organizationId,
      workspaceId,
      entityId,
      driveId: "b!drive",
      itemId,
      webUrl: `https://contoso.sharepoint.com/Shared%20Documents/${itemId}.docx`,
      remoteEtag: `"{${itemId}},1"`,
      remoteContentHash: "0".repeat(64),
      createdBy: userId,
    })),
  );
  const endedAt = new Date("2026-01-15T09:00:00.000Z");
  await database.insert(sharepointWriteRuns).values(
    documents.map(({ entityId, runId }) => ({
      id: runId,
      organizationId,
      workspaceId,
      entityId,
      entityVersionId: createSafeId<"entityVersion">(),
      kind: SHAREPOINT_WRITE_RUN_KIND.update,
      requestedBy: userId,
      status: SHAREPOINT_WRITE_RUN_STATUS.completed,
      outcome: SHAREPOINT_WRITE_RUN_OUTCOME.pushed,
      startedAt: endedAt,
      finishedAt: endedAt,
    })),
  );
  return documents;
};

/** One of `size` runs of a matter; the others must not grow its read. */
export const seedSharepointWriteRunScaling = async (
  database: TestDatabase,
  options: SeedWriteRunsOptions,
) => {
  const [target = panic("Write run scaling needs a run")] =
    await seedSharepointWriteRuns(database, options);
  return {
    database: withQueryLogger(database, queryCountLogger),
    organizationId: options.organizationId,
    runId: target.runId,
    userId: options.userId,
    workspaceId: options.workspaceId,
  };
};

type WriteRunScalingFixture = Awaited<
  ReturnType<typeof seedSharepointWriteRunScaling>
>;

export const sharepointWriteRunScalingScenario = {
  name: "sharepoint write run",
  definition: getSharepointWriteRun,
  /** The caller turns FEATURE_SHAREPOINT on through its test-state fixture. */
  measure: async ({
    database,
    organizationId,
    runId,
    userId,
    workspaceId,
  }: WriteRunScalingFixture) =>
    await runWithMeasuredQueryCounter(async (counter) => {
      const response = await getSharepointWriteRun.handler(
        createTestHandlerContext<
          Parameters<typeof getSharepointWriteRun.handler>[0]
        >({
          safeDb: createSafeDb(
            markRlsDatabase(database),
            [workspaceId],
            organizationId,
            userId,
          ),
          scopedDb: NO_DB,
          audit: NO_AUDIT,
          workspaceId,
          session: { activeOrganizationId: organizationId },
          user: { id: userId },
          params: { workspaceId, runId },
        }),
      );
      if (response instanceof HttpStatusResponse || response.link === null) {
        return panic("Write run scaling requires a run and its link");
      }
      return {
        statements: counter.count,
        transactionRoundTrips: counter.transactions,
        responseBytes: Buffer.byteLength(JSON.stringify(response)),
        rows: 1,
      };
    }),
};
