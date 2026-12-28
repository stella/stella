import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";
import { createTestClock } from "@stll/test-kit";

import { organization } from "@/api/db/auth-schema";
import { safeDbFromScoped } from "@/api/db/safe-db";
import type { SafeDb } from "@/api/db/safe-db";
import {
  BUFFER_OBJECT_CLEANUP_INTENT_STATUS,
  bufferObjectCleanupIntents,
  workspaces,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  lockObjectCleanupIntentsForWriter,
  lockOrganizationObjectIntentsForWriter,
  reserveBufferIntent,
  reserveObjectCleanupIntentsForKey,
} from "@/api/lib/buffer-intent-reconciliation";
import { recordOrganizationStorageTeardown } from "@/api/lib/organization-storage-teardown";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { withInterleaving } from "@/api/tests/helpers/transaction-interleaving";

const databaseUrl = process.env["DATABASE_URL"];
const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const clock = createTestClock();

if (!databaseUrl || !enabled) {
  describe.skip("organization storage teardown locks (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {});
  });
} else {
  describe("organization storage teardown locks (postgres)", () => {
    test("sealing the matters waits out a writer holding a matter row", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        const organizationId = mintAuthProviderId<"organization">();
        const workspaceId = createSafeId<"workspace">();
        try {
          await db.insert(organization).values({
            id: organizationId,
            name: "Teardown lock fixture",
            slug: `teardown-lock-${organizationId}`,
            createdAt: new Date(clock.now()),
          });
          await db.insert(workspaces).values({
            id: workspaceId,
            organizationId,
            name: "Teardown lock fixture",
            reference: workspaceId,
          });
          await withInterleaving({
            databaseUrl,
            schedules: [["a.write", "b.teardown", "a.commit", "b.commit"]],
            a: {
              steps: [
                {
                  // The lock a writer holds on its matter: a status read
                  // under lock, or the foreign-key check of a row it inserts.
                  name: "write",
                  run: async (tx) => {
                    expect(
                      await tx
                        .select({ status: workspaces.status })
                        .from(workspaces)
                        .where(eq(workspaces.id, workspaceId))
                        .for("key share"),
                    ).toEqual([{ status: WORKSPACE_STATUS.active }]);
                  },
                },
              ],
            },
            b: {
              steps: [
                {
                  name: "teardown",
                  run: async (tx) => {
                    await recordOrganizationStorageTeardown({
                      organizationId,
                      tx,
                    });
                  },
                },
              ],
            },
            reset: async () => {
              await db
                .update(workspaces)
                .set({ status: WORKSPACE_STATUS.active })
                .where(eq(workspaces.id, workspaceId));
            },
            readState: async () =>
              await db
                .select({ status: workspaces.status })
                .from(workspaces)
                .where(eq(workspaces.id, workspaceId)),
            invariant: ({ blocked, outcomes, state }) => {
              expect(blocked).toEqual(["b.teardown"]);
              expect(outcomes.a).toEqual({ status: "committed" });
              expect(outcomes.b).toEqual({ status: "committed" });
              expect(state).toEqual([{ status: WORKSPACE_STATUS.deleting }]);
            },
          });
        } finally {
          await deleteOrganizationsForTest(db, [organizationId]);
        }
      });
    });

    type ReservationScope = {
      organizationId: SafeId<"organization">;
      safeDb: SafeDb;
      workspaceId: SafeId<"workspace">;
    };

    const RESERVATIONS = [
      {
        writer: "a generated file",
        reserve: async ({
          organizationId,
          safeDb,
          workspaceId,
        }: ReservationScope): Promise<unknown> =>
          await reserveObjectCleanupIntentsForKey({
            objectKey: `${organizationId}/${workspaceId}/late.docx`,
            organizationId,
            safeDb,
            workspaceIds: [workspaceId],
          }),
      },
      {
        writer: "a member's document",
        reserve: async (scope: ReservationScope): Promise<unknown> =>
          await Result.tryPromise({
            try: async () =>
              await reserveBufferIntent({
                ...scope,
                fileName: "Late.docx",
                mimeType: DOCX_MIME_TYPE,
                purpose: "entity_create",
                purposeData: {
                  type: "entity_create",
                  propertyId: createSafeId<"property">(),
                  reservedFileId: Bun.randomUUIDv7(),
                },
                sha256Hex: "0".repeat(64),
                sizeBytes: 1,
                userId: mintAuthProviderId<"user">(),
              }),
            catch: (cause) => cause,
          }),
      },
    ] as const;

    test.each(RESERVATIONS)(
      "$writer reserved while its matter is being deleted waits, then is refused",
      async ({ reserve }) => {
        await withGatedTestClients(databaseUrl, async ({ openClient }) => {
          const { db } = openClient();
          const organizationId = mintAuthProviderId<"organization">();
          const workspaceId = createSafeId<"workspace">();
          let reserved: unknown;
          try {
            await db.insert(organization).values({
              id: organizationId,
              name: "Reservation lock fixture",
              slug: `reservation-lock-${organizationId}`,
              createdAt: new Date(clock.now()),
            });
            await db.insert(workspaces).values({
              id: workspaceId,
              organizationId,
              name: "Reservation lock fixture",
              reference: workspaceId,
            });
            await withInterleaving({
              databaseUrl,
              schedules: [["a.seal", "b.reserve", "a.commit", "b.commit"]],
              a: {
                steps: [
                  {
                    name: "seal",
                    run: async (tx) =>
                      await tx
                        .update(workspaces)
                        .set({ status: WORKSPACE_STATUS.deleting })
                        .where(eq(workspaces.id, workspaceId)),
                  },
                ],
              },
              b: {
                steps: [
                  {
                    name: "reserve",
                    run: async (tx) => {
                      reserved = await reserve({
                        organizationId,
                        safeDb: safeDbFromScoped(async (run) => await run(tx)),
                        workspaceId,
                      });
                    },
                  },
                ],
              },
              reset: async () => {
                await db
                  .update(workspaces)
                  .set({ status: WORKSPACE_STATUS.active })
                  .where(eq(workspaces.id, workspaceId));
              },
              readState: async () =>
                await db.$count(
                  bufferObjectCleanupIntents,
                  eq(bufferObjectCleanupIntents.organizationId, organizationId),
                ),
              invariant: ({ blocked, outcomes, state }) => {
                expect(blocked).toEqual(["b.reserve"]);
                expect(outcomes.a).toEqual({ status: "committed" });
                expect(outcomes.b).toEqual({ status: "committed" });
                expect(reserved).toMatchObject({
                  status: "error",
                  error: { cause: { message: "Workspace is not active" } },
                });
                expect(state).toBe(0);
              },
            });
          } finally {
            await db
              .delete(bufferObjectCleanupIntents)
              .where(
                eq(bufferObjectCleanupIntents.organizationId, organizationId),
              );
            await deleteOrganizationsForTest(db, [organizationId]);
          }
        });
      },
    );

    test("deleting an organization waits for a file reserved without a matter and takes it over", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        const organizationId = mintAuthProviderId<"organization">();
        const reservedFiles = eq(
          bufferObjectCleanupIntents.organizationId,
          organizationId,
        );
        try {
          await db.insert(organization).values({
            id: organizationId,
            name: "Reservation fence fixture",
            slug: `reservation-fence-${organizationId}`,
            createdAt: new Date(clock.now()),
          });
          await withInterleaving({
            databaseUrl,
            schedules: [["a.reserve", "b.teardown", "a.commit", "b.commit"]],
            a: {
              steps: [
                {
                  name: "reserve",
                  run: async (tx) => {
                    const reserved = await reserveObjectCleanupIntentsForKey({
                      objectKey: `${organizationId}/note.png`,
                      organizationId,
                      safeDb: safeDbFromScoped(async (run) => await run(tx)),
                      workspaceIds: [],
                    });
                    expect(Result.isOk(reserved)).toBe(true);
                  },
                },
              ],
            },
            b: {
              steps: [
                {
                  name: "teardown",
                  run: async (tx) =>
                    await recordOrganizationStorageTeardown({
                      organizationId,
                      tx,
                    }),
                },
              ],
            },
            reset: async () => {
              await db.delete(bufferObjectCleanupIntents).where(reservedFiles);
            },
            readState: async () =>
              await db
                .select({ status: bufferObjectCleanupIntents.status })
                .from(bufferObjectCleanupIntents)
                .where(reservedFiles),
            invariant: ({ blocked, outcomes, state }) => {
              expect(blocked).toEqual(["b.teardown"]);
              expect(outcomes.a).toEqual({ status: "committed" });
              expect(outcomes.b).toEqual({ status: "committed" });
              expect(state).toEqual([
                { status: BUFFER_OBJECT_CLEANUP_INTENT_STATUS.RECOVERING },
              ]);
            },
          });
        } finally {
          await db.delete(bufferObjectCleanupIntents).where(reservedFiles);
          await deleteOrganizationsForTest(db, [organizationId]);
        }
      });
    });

    type PublicationIds = {
      intentId: SafeId<"pendingUpload">;
      organizationId: SafeId<"organization">;
      workspaceId: SafeId<"workspace">;
    };

    const lockMatter = async (
      tx: Transaction,
      { workspaceId }: PublicationIds,
    ) =>
      await tx
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(eq(workspaces.id, workspaceId))
        .for("update");

    const PUBLICATIONS = [
      {
        name: "locks its matter, then its intent",
        open: lockMatter,
        finish: async (tx: Transaction, { intentId }: PublicationIds) =>
          await lockObjectCleanupIntentsForWriter(tx, [intentId]),
      },
      {
        name: "opens with the object fence and ends with an audit row",
        open: async (tx: Transaction, ids: PublicationIds) => {
          await lockOrganizationObjectIntentsForWriter(tx, ids.organizationId);
          await lockMatter(tx, ids);
        },
        finish: async (
          tx: Transaction,
          { intentId, organizationId }: PublicationIds,
        ) => {
          await lockObjectCleanupIntentsForWriter(tx, [intentId]);
          // The foreign-key check of the audit row.
          await tx
            .select({ id: organization.id })
            .from(organization)
            .where(eq(organization.id, organizationId))
            .for("key share");
        },
      },
    ] as const;

    test.each(PUBLICATIONS)(
      "the teardown waits out a publication that $name",
      async ({ open, finish }) => {
        await withGatedTestClients(databaseUrl, async ({ openClient }) => {
          const { db } = openClient();
          const ids: PublicationIds = {
            intentId: createSafeId<"pendingUpload">(),
            organizationId: mintAuthProviderId<"organization">(),
            workspaceId: createSafeId<"workspace">(),
          };
          const { intentId, organizationId, workspaceId } = ids;
          const intentRow = eq(bufferObjectCleanupIntents.id, intentId);
          try {
            await db.insert(organization).values({
              id: organizationId,
              name: "Teardown publication fixture",
              slug: `teardown-publication-${organizationId}`,
              createdAt: new Date(clock.now()),
            });
            await db.insert(workspaces).values({
              id: workspaceId,
              organizationId,
              name: "Teardown publication fixture",
              reference: workspaceId,
            });
            await withInterleaving({
              databaseUrl,
              schedules: [
                ["a.open", "b.teardown", "a.finish", "a.commit", "b.commit"],
              ],
              a: {
                steps: [
                  { name: "open", run: async (tx) => await open(tx, ids) },
                  { name: "finish", run: async (tx) => await finish(tx, ids) },
                ],
              },
              b: {
                steps: [
                  {
                    name: "teardown",
                    run: async (tx) =>
                      await recordOrganizationStorageTeardown({
                        organizationId,
                        tx,
                      }),
                  },
                ],
              },
              reset: async () => {
                await db
                  .update(workspaces)
                  .set({ status: WORKSPACE_STATUS.active })
                  .where(eq(workspaces.id, workspaceId));
                await db.delete(bufferObjectCleanupIntents).where(intentRow);
                await db.insert(bufferObjectCleanupIntents).values({
                  id: intentId,
                  objectKey: `${organizationId}/${workspaceId}/${intentId}.docx`,
                  organizationId,
                  status: BUFFER_OBJECT_CLEANUP_INTENT_STATUS.WRITING,
                  workspaceId,
                });
              },
              readState: async () =>
                await db
                  .select({ status: bufferObjectCleanupIntents.status })
                  .from(bufferObjectCleanupIntents)
                  .where(intentRow),
              invariant: ({ blocked, outcomes, state }) => {
                expect(blocked).toEqual(["b.teardown"]);
                expect(outcomes.a).toEqual({ status: "committed" });
                expect(outcomes.b).toEqual({ status: "committed" });
                expect(state).toEqual([
                  { status: BUFFER_OBJECT_CLEANUP_INTENT_STATUS.RECOVERING },
                ]);
              },
            });
          } finally {
            await db.delete(bufferObjectCleanupIntents).where(intentRow);
            await deleteOrganizationsForTest(db, [organizationId]);
          }
        });
      },
    );
  });
}
