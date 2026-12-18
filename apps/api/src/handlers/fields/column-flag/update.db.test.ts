import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { organization, user } from "@/api/db/auth-schema";
import {
  cellMetadata,
  entities,
  entityVersions,
  properties,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { createSafeId } from "@/api/lib/branded-types";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import {
  getTestDb,
  releaseTestDb,
  type TestDatabase,
} from "@/api/tests/security/test-utils";

import markColumnFlag from "./update";

type Context = Parameters<typeof markColumnFlag.handler>[0];

const organizationId = mintAuthProviderId<"organization">();
const userId = mintAuthProviderId<"user">();
let db: TestDatabase;

// timeout: boot the isolated PGlite engine and apply the schema on cold workers.
beforeAll(
  async () => {
    db = await getTestDb();
    await db.insert(organization).values({
      id: organizationId,
      name: "Column review",
      slug: organizationId,
      createdAt: new Date("2026-01-01T00:00:00Z"),
    });
    await db.insert(user).values({
      id: userId,
      name: "Reviewer",
      email: `${userId}@example.test`,
    });
  },
  { timeout: 30_000 },
);

afterAll(async () => {
  await deleteOrganizationsForTest(db, [organizationId]);
  await db.delete(user).where(eq(user.id, userId));
  await releaseTestDb();
});

test.each(["verified", "locked"] as const)(
  "column %s and undo respect each document's current write state",
  async (flag) => {
    const workspaceId = createSafeId<"workspace">();
    const propertyId = createSafeId<"property">();
    await db
      .insert(workspaces)
      .values({ id: workspaceId, organizationId, name: flag, reference: flag });
    await db.insert(properties).values({
      id: propertyId,
      workspaceId,
      name: "Clause",
      content: { version: 1, type: "text" },
      tool: { version: 1, type: "manual-input" },
      status: "fresh",
    });

    const addDocument = async (readOnly: boolean) => {
      const id = createSafeId<"entity">();
      const currentVersionId = createSafeId<"entityVersion">();
      await db.insert(entities).values({ id, workspaceId, name: id, readOnly });
      await db.insert(entityVersions).values({
        id: currentVersionId,
        entityId: id,
        workspaceId,
        versionNumber: 1,
      });
      await db
        .update(entities)
        .set({ currentVersionId })
        .where(eq(entities.id, id));
      return { id, currentVersionId };
    };
    await addDocument(true);
    const writable = await addDocument(false);
    const safeDb = createSafeDb(db, [workspaceId], organizationId, userId);
    const audited: string[] = [];
    const apply = async (onlyAddedAt?: string) =>
      await markColumnFlag.handler(
        createTestHandlerContext<Context>({
          audit: (_tx, events) => {
            for (const event of Array.isArray(events) ? events : [events]) {
              audited.push(event.resourceId);
            }
          },
          safeDb,
          scopedDb: NO_DB,
          session: { activeOrganizationId: organizationId },
          user: { id: userId },
          workspaceId,
          body: {
            propertyId,
            filters: [],
            flag,
            set: onlyAddedAt === undefined,
            onlyAddedAt,
          },
        }),
      );
    const readCells = async () =>
      await db
        .select({
          version: cellMetadata.entityVersionId,
          metadata: cellMetadata.metadata,
        })
        .from(cellMetadata)
        .where(eq(cellMetadata.propertyId, propertyId));
    const result = await apply();
    expect(result).toMatchObject({ success: true, updatedCount: 1 });
    if ("code" in result) {
      return;
    }
    const marked = await readCells();
    expect(marked).toEqual([
      {
        version: writable.currentVersionId,
        metadata: expect.objectContaining({
          locked: true,
          manualFlags: flag === "verified" ? ["verified"] : [],
        }),
      },
    ]);
    expect(audited).toEqual([`${writable.currentVersionId}:${propertyId}`]);

    await db
      .update(entities)
      .set({ readOnly: true })
      .where(eq(entities.id, writable.id));
    expect(await apply(result.addedAt)).toMatchObject({
      success: true,
      updatedCount: 0,
    });
    expect(await readCells()).toEqual(marked);
    expect(audited).toHaveLength(1);
  },
);
