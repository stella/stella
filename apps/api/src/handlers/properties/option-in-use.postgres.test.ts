import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import { PROPERTY_OPTION_IN_USE_CODE } from "@stll/api-contract/property-policy";
import type { ConditionNode } from "@stll/conditions";

import { organization, user } from "@/api/db/auth-schema";
import { safeDbFromScoped } from "@/api/db/safe-db";
import type { SafeDb } from "@/api/db/safe-db";
import { properties, propertyDependencies, workspaces } from "@/api/db/schema";
import updateProperty from "@/api/handlers/properties/update";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { waitForBlockedPid } from "@/api/tests/helpers/wait-for-blocked-pid";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgres = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const TEXT = { version: 1 as const, type: "text" as const };
const KIND = (...options: string[]) => ({
  version: 1 as const,
  type: "single-select" as const,
  options: options.map((value) => ({ value, color: "blue" as const })),
  fallback: null,
});
const BY_HAND = { version: 1 as const, type: "manual-input" as const };
const ASK = {
  version: 1 as const,
  type: "ai-model" as const,
  prompt: "Which penalty?",
};

type UpdateBody = Parameters<typeof updateProperty.handler>[0]["body"];

const sessionPid = async (db: GatedTestDb) =>
  (await db.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`)).at(0)
    ?.pid ?? panic("The session has no process");

if (!databaseUrl || !runPostgres) {
  describe.skip("options in use on PostgreSQL", () => {
    test("requires DATABASE_URL and STELLA_RUN_POSTGRES_TESTS=true", () => {});
  });
} else {
  test("a rename waits for a condition that is being saved, then sees it", async () => {
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const { db, sql: observer } = openClient();
      const conditionDb = openClient({ max: 1 }).db;
      const renameDb = openClient({ max: 1 }).db;
      const organizationId = mintAuthProviderId<"organization">();
      const userId = mintAuthProviderId<"user">();
      const workspaceId = createSafeId<"workspace">();
      const kindId = createSafeId<"property">();
      // The condition names Kind but hangs on Area, so no foreign key locks the
      // row of Kind: only the lock on the matter makes the rename wait.
      const areaId = createSafeId<"property">();
      const penaltyId = createSafeId<"property">();
      await db.insert(user).values({
        id: userId,
        name: "Fixture user",
        email: `${userId}@example.test`,
        emailVerified: true,
      });
      await db.insert(organization).values({
        id: organizationId,
        name: "Option fixture",
        slug: organizationId,
        createdAt: new Date("2026-01-05T09:00:00Z"),
      });

      const save = async (
        safeDb: SafeDb,
        propertyId: SafeId<"property">,
        change: Pick<UpdateBody, "name" | "content" | "tool">,
      ): Promise<unknown> => {
        const stored =
          (await db.query.properties.findFirst({
            where: { id: { eq: propertyId } },
          })) ?? panic("No column");
        return await updateProperty.handler(
          createTestHandlerContext<
            Parameters<typeof updateProperty.handler>[0]
          >({
            audit: auditRecorderDouble(() => undefined),
            body: {
              ...change,
              expectedUpdatedAt: stored.updatedAt.toISOString(),
            },
            params: { workspaceId, propertyId },
            safeDb,
            scopedDb: NO_DB,
            session: { activeOrganizationId: organizationId },
            user: { id: userId },
            workspaceId,
          }),
        );
      };

      const written = Promise.withResolvers<undefined>();
      const commit = Promise.withResolvers<undefined>();
      const condition: ConditionNode = {
        type: "compare",
        left: { type: "property", propertyId: kindId },
        op: "eq",
        right: { type: "literal", value: "NDA" },
      };
      const attempts: Promise<unknown>[] = [];
      try {
        await db.insert(workspaces).values({
          id: workspaceId,
          organizationId,
          name: "Option fixture matter",
          reference: workspaceId,
        });
        await db.insert(properties).values([
          {
            id: kindId,
            workspaceId,
            name: "Kind",
            status: "fresh",
            content: KIND("NDA", "Lease"),
            tool: BY_HAND,
          },
          {
            id: areaId,
            workspaceId,
            name: "Area",
            status: "fresh",
            content: TEXT,
            tool: BY_HAND,
          },
          {
            id: penaltyId,
            workspaceId,
            name: "Penalty",
            status: "fresh",
            content: TEXT,
            tool: ASK,
          },
        ]);
        await db.insert(propertyDependencies).values({
          workspaceId,
          propertyId: penaltyId,
          dependsOnPropertyId: areaId,
          condition: null,
        });
        const holdingPid = await sessionPid(conditionDb);
        const waitingPid = await sessionPid(renameDb);

        // The real save of the condition, stopped between write and commit.
        const savingCondition = save(
          safeDbFromScoped(
            async (run) =>
              await conditionDb.transaction(async (tx) => {
                const result = await run(tx);
                const [dependency] = await tx
                  .select({ condition: propertyDependencies.condition })
                  .from(propertyDependencies)
                  .where(eq(propertyDependencies.propertyId, penaltyId));
                if (dependency?.condition) {
                  written.resolve(undefined);
                  await commit.promise;
                }
                return result;
              }),
          ),
          penaltyId,
          {
            name: "Penalty",
            content: TEXT,
            tool: {
              ...ASK,
              dependencies: [{ dependsOnPropertyId: areaId, condition }],
            },
          },
        );
        attempts.push(savingCondition);
        await Promise.race([
          written.promise,
          savingCondition.then((result) =>
            panic(`The condition was not written: ${JSON.stringify(result)}`),
          ),
        ]);

        const renaming = save(
          safeDbFromScoped(
            async (run) =>
              await renameDb.transaction(async (tx) => await run(tx)),
          ),
          kindId,
          {
            name: "Kind",
            content: KIND("Confidentiality", "Lease"),
            tool: BY_HAND,
          },
        );
        attempts.push(renaming);
        await waitForBlockedPid(observer, { holdingPid, waitingPid });
        commit.resolve(undefined);

        expect(await renaming).toMatchObject({
          code: 409,
          response: {
            code: PROPERTY_OPTION_IN_USE_CODE,
            optionsInUse: [{ option: "NDA", columns: ["Penalty"] }],
          },
        });
        const kind = await db.query.properties.findFirst({
          where: { id: { eq: kindId } },
        });
        expect(kind?.content).toEqual(KIND("NDA", "Lease"));
      } finally {
        commit.resolve(undefined);
        await Promise.allSettled(attempts);
        await db
          .delete(propertyDependencies)
          .where(eq(propertyDependencies.workspaceId, workspaceId));
        await deleteOrganizationsForTest(db, [organizationId]);
        await db.delete(user).where(eq(user.id, userId));
      }
    });
  });
}
