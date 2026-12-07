import { panic, Result } from "better-result";
import { eq } from "drizzle-orm";

import type { SafeDb } from "@/api/db/safe-db";
import {
  entities,
  organizationSettings,
  sharepointFileLinks,
} from "@/api/db/schema";
import getSharepointLink from "@/api/handlers/sharepoint/links/get";
import { HttpStatusResponse } from "@/api/http/status";
import { createSafeId } from "@/api/lib/branded-types";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

/**
 * One opted-in organization with `size` linked documents in one matter. The
 * measured call reads the first document's link; every other link is stored
 * input that must not grow the read.
 */
export const seedSharepointLinkScaling = async (
  db: GatedTestDb,
  size: number,
) => {
  const organizationId = mintAuthProviderId<"organization">();
  const userId = mintAuthProviderId<"user">();
  const workspaceId = createSafeId<"workspace">();
  const entityIds = Array.from({ length: size }, () =>
    createSafeId<"entity">(),
  );
  const entityId = entityIds.at(0) ?? panic("Link scaling needs a document");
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
      id: createSafeId<"sharepointFileLink">(),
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
        .delete(sharepointFileLinks)
        .where(eq(sharepointFileLinks.organizationId, organizationId));
      await db.delete(entities).where(eq(entities.workspaceId, workspaceId));
      await db
        .delete(organizationSettings)
        .where(eq(organizationSettings.organizationId, organizationId));
    },
  };
};

type SharepointLinkFixture = Awaited<
  ReturnType<typeof seedSharepointLinkScaling>
>;

export const sharepointLinkScalingScenario = {
  name: "sharepoint document link",
  definition: getSharepointLink,
  /** The caller turns FEATURE_SHAREPOINT on through its test-state fixture. */
  measure: async (fixture: SharepointLinkFixture) =>
    await runWithMeasuredQueryCounter(async (counter) => {
      const response = await getSharepointLink.handler(
        asTestRaw<Parameters<typeof getSharepointLink.handler>[0]>({
          session: { activeOrganizationId: fixture.organizationId },
          user: { id: fixture.userId },
          memberRole: sessionMemberRole("member"),
          safeDb: fixture.safeDb,
          workspaceId: fixture.workspaceId,
          params: {
            workspaceId: fixture.workspaceId,
            entityId: fixture.entityId,
          },
          request: new Request("https://example.test/v1/sharepoint/links"),
          route: "/v1/sharepoint/links/:workspaceId/:entityId",
        }),
      );
      if (response instanceof HttpStatusResponse) {
        return panic(
          `A link read must return the document's link: ${JSON.stringify(response)}`,
        );
      }
      return {
        statements: counter.count,
        transactionRoundTrips: counter.transactions,
        responseBytes: Buffer.byteLength(JSON.stringify(response)),
        rows: 1,
      };
    }),
};
