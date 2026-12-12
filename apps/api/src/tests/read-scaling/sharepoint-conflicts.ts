import { panic, Result } from "better-result";
import { eq } from "drizzle-orm";

import type { SafeDb } from "@/api/db/safe-db";
import {
  entities,
  organizationSettings,
  sharepointFileLinks,
  sharepointSyncConflicts,
} from "@/api/db/schema";
import listSharepointConflicts from "@/api/handlers/sharepoint/conflicts/list";
import { HttpStatusResponse } from "@/api/http/status";
import { createSafeId } from "@/api/lib/branded-types";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

/**
 * One opted-in organization with `size` linked documents in one matter, each
 * with an open sync conflict. The measured call lists the first document's
 * conflicts; every other conflict is stored input that must not grow the read.
 */
export const seedSharepointConflictScaling = async (
  db: GatedTestDb,
  size: number,
) => {
  const organizationId = mintAuthProviderId<"organization">();
  const userId = mintAuthProviderId<"user">();
  const workspaceId = createSafeId<"workspace">();
  const entityIds = Array.from({ length: size }, () =>
    createSafeId<"entity">(),
  );
  const entityId =
    entityIds.at(0) ?? panic("Conflict scaling needs a document");
  const linkIds = entityIds.map(() => createSafeId<"sharepointFileLink">());
  await db.insert(organizationSettings).values({
    id: createSafeId<"organizationSettings">(),
    organizationId,
    sharepointConnectionEnabled: true,
  });
  // The handler answers only for documents the caller can see.
  await db.insert(entities).values(
    entityIds.map((id) => ({
      id,
      workspaceId,
      kind: "document" as const,
      name: "Linked document",
    })),
  );
  await db.insert(sharepointFileLinks).values(
    entityIds.map((id, index) => ({
      id: linkIds[index] ?? panic("Every document has a link"),
      organizationId,
      workspaceId,
      entityId: id,
      driveId: "b!drive",
      itemId: `01ITEM${String(index).padStart(6, "0")}`,
      webUrl: `https://contoso.sharepoint.com/Shared%20Documents/${index}.docx`,
      remoteEtag: `"{${index}},1"`,
      remoteContentHash: "0".repeat(64),
      createdBy: userId,
    })),
  );
  await db.insert(sharepointSyncConflicts).values(
    entityIds.map((id, index) => ({
      id: createSafeId<"sharepointSyncConflict">(),
      organizationId,
      workspaceId,
      linkId: linkIds[index] ?? panic("Every document has a link"),
      entityId: id,
      localVersionId: createSafeId<"entityVersion">(),
      remoteVersionId: createSafeId<"entityVersion">(),
      userId,
      reason: "remote_changed" as const,
    })),
  );
  const safeDb: SafeDb = async (work) =>
    await Result.tryPromise(async () => await db.transaction(work));
  return {
    organizationId,
    userId,
    workspaceId,
    entityId,
    safeDb,
    cleanup: async () => {
      await db
        .delete(sharepointSyncConflicts)
        .where(eq(sharepointSyncConflicts.organizationId, organizationId));
      await db
        .delete(sharepointFileLinks)
        .where(eq(sharepointFileLinks.organizationId, organizationId));
      await db.delete(entities).where(eq(entities.workspaceId, workspaceId));
      await db
        .delete(organizationSettings)
        .where(eq(organizationSettings.organizationId, organizationId));
    },
  };
};

type SharepointConflictFixture = Awaited<
  ReturnType<typeof seedSharepointConflictScaling>
>;

export const sharepointConflictScalingScenario = {
  name: "sharepoint document conflicts",
  definition: listSharepointConflicts,
  /** The caller turns FEATURE_SHAREPOINT on through its test-state fixture. */
  measure: async (fixture: SharepointConflictFixture) =>
    await runWithMeasuredQueryCounter(async (counter) => {
      const response = await listSharepointConflicts.handler(
        asTestRaw<Parameters<typeof listSharepointConflicts.handler>[0]>({
          session: { activeOrganizationId: fixture.organizationId },
          user: { id: fixture.userId },
          memberRole: sessionMemberRole("member"),
          safeDb: fixture.safeDb,
          workspaceId: fixture.workspaceId,
          params: {
            workspaceId: fixture.workspaceId,
            entityId: fixture.entityId,
          },
          query: {},
          request: new Request("https://example.test/v1/sharepoint/conflicts"),
          route: "/v1/sharepoint/conflicts/:workspaceId/:entityId",
        }),
      );
      if (response instanceof HttpStatusResponse) {
        return panic(
          `A conflict list must answer the document's conflicts: ${JSON.stringify(response)}`,
        );
      }
      return {
        statements: counter.count,
        transactionRoundTrips: counter.transactions,
        responseBytes: Buffer.byteLength(JSON.stringify(response)),
        rows: response.conflicts.length,
      };
    }),
};
