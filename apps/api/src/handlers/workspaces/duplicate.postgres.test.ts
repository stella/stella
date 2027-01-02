import { describe, expect, test } from "bun:test";
import { and, eq, ne } from "drizzle-orm";

import { member, organization, user } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  entities,
  entityVersions,
  fields,
  properties,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import {
  createMembershipSafeDb,
  createMembershipScopedDb,
  markRlsDatabase,
} from "@/api/db/scoped";
import { createSafeId } from "@/api/lib/branded-types";
import { requestNativeExtractionRuns } from "@/api/lib/search/process-extraction";
import {
  enqueueEntitySearchRepairs,
  enqueueWorkspaceSearchRepairs,
} from "@/api/lib/search/projection-repair-queue";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { betweenMatterReads } from "@/api/tests/helpers/between-matter-reads";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { interceptSafeDb } from "@/api/tests/helpers/intercept-safe-db";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";

import { createDuplicateWorkspace } from "./duplicate";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgres = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const AT = new Date("2026-01-05T09:00:00Z");
const KIND = (...options: string[]) => ({
  version: 1 as const,
  type: "single-select" as const,
  options: options.map((value) => ({ value, color: "blue" as const })),
  fallback: null,
});
const picked = (value: string) => ({
  version: 1 as const,
  type: "single-select" as const,
  value,
});

if (!databaseUrl || !runPostgres) {
  describe.skip("the copy of a matter on PostgreSQL", () => {
    test("requires DATABASE_URL and STELLA_RUN_POSTGRES_TESTS=true", () => {});
  });
} else {
  test.each([{ key: null }, { key: "copy-once" }])(
    "a matter copied while an option is added and picked has both or neither, asked for with the key $key",
    async ({ key }) => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        const editing = openClient().db;
        const copying = markRlsDatabase(openClient().db);
        const organizationId = mintAuthProviderId<"organization">();
        const userId = mintAuthProviderId<"user">();
        const workspaceId = createSafeId<"workspace">();
        const kindId = createSafeId<"property">();
        const entityId = createSafeId<"entity">();
        const versionId = createSafeId<"entityVersion">();
        try {
          await db.insert(user).values({
            id: userId,
            name: "Copying member",
            email: `${userId}@example.test`,
          });
          await db.insert(organization).values({
            id: organizationId,
            name: "Copy fixture",
            slug: organizationId,
            createdAt: AT,
          });
          await db.insert(member).values({
            id: Bun.randomUUIDv7(),
            organizationId,
            userId,
            role: "owner",
            createdAt: AT,
          });
          await db.insert(workspaces).values({
            id: workspaceId,
            organizationId,
            name: "Copy fixture matter",
            reference: workspaceId,
          });
          await db.insert(workspaceMembers).values({ workspaceId, userId });
          await db.insert(properties).values({
            id: kindId,
            workspaceId,
            name: "Kind",
            status: "fresh",
            content: KIND("Lease"),
            tool: { version: 1, type: "manual-input" },
          });
          await db.insert(entities).values({
            id: entityId,
            workspaceId,
            name: "Agreement",
            kind: "document",
          });
          await db
            .insert(entityVersions)
            .values({ id: versionId, workspaceId, entityId, versionNumber: 1 });
          await db
            .update(entities)
            .set({ currentVersionId: versionId })
            .where(eq(entities.id, entityId));
          await db.insert(fields).values({
            workspaceId,
            propertyId: kindId,
            entityVersionId: versionId,
            content: picked("Lease"),
          });

          const { changes, during } = betweenMatterReads(
            async () =>
              await editing.transaction(async (tx) => {
                await tx
                  .update(properties)
                  .set({ content: KIND("Lease", "Will") })
                  .where(eq(properties.id, kindId));
                await tx
                  .update(fields)
                  .set({ content: picked("Will") })
                  .where(eq(fields.entityVersionId, versionId));
                return "committed";
              }),
          );
          const duplicate = createDuplicateWorkspace({
            enqueueDocumentProcessingRun: async () => undefined,
            enqueueEntitySearchRepairs,
            enqueueWorkspaceSearchRepairs,
            flushEntitySearchRepairs: async () => ({ failed: 0, repaired: 0 }),
            flushWorkspaceSearchRepairs: async () => ({
              failed: 0,
              repaired: 0,
            }),
            requestNativeExtractionRuns,
          });
          const identity = {
            organizationId,
            serverValidatedWorkspaceIds: [],
            userId,
          };
          const memberDb = createMembershipScopedDb(copying, identity);
          const scopedDb: ScopedDb = async (work) =>
            await memberDb(async (tx) => await work(during(tx)));
          const ask = async () =>
            await duplicate.handler(
              createTestHandlerContext<Parameters<typeof duplicate.handler>[0]>(
                {
                  audit: auditRecorderDouble(() => undefined),
                  body: { includeContent: true },
                  params: { workspaceId },
                  request: new Request("https://example.test/duplicate", {
                    method: "POST",
                    headers: key === null ? {} : { "Idempotency-Key": key },
                  }),
                  safeDb: interceptSafeDb(
                    createMembershipSafeDb(copying, identity),
                    (run) => async (work, retry) =>
                      await run(async (tx) => await work(during(tx)), retry),
                  ),
                  scopedDb,
                  session: { activeOrganizationId: organizationId },
                  user: { id: userId },
                  workspaceId,
                },
              ),
            );

          const answer = await ask();
          expect(changes).toEqual(["committed"]);
          expect(answer).not.toHaveProperty("code");
          if (key !== null) {
            const repeated = await ask();
            expect(
              repeated instanceof Response ? await repeated.json() : repeated,
            ).toEqual(answer);
          }
          const copies = await db
            .select({ options: properties.content, cell: fields.content })
            .from(fields)
            .innerJoin(properties, eq(properties.id, fields.propertyId))
            .innerJoin(workspaces, eq(workspaces.id, fields.workspaceId))
            .where(
              and(
                eq(workspaces.organizationId, organizationId),
                ne(workspaces.id, workspaceId),
              ),
            );
          // As the matter was when the copy began to read it.
          expect(copies).toEqual([
            { options: KIND("Lease"), cell: picked("Lease") },
          ]);
        } finally {
          await deleteOrganizationsForTest(db, [organizationId]);
          await db.delete(user).where(eq(user.id, userId));
        }
      });
    },
  );
}
