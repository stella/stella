import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";

import { member, organization, user } from "@/api/db/auth-schema";
import {
  documentReviewRuns,
  entities,
  playbookDefinitions,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import {
  createMembershipSafeDb,
  createMembershipScopedDb,
  markRlsDatabase,
} from "@/api/db/scoped";
import { HttpStatusResponse } from "@/api/http/status";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";

import createPlaybookFromRun from "./create";

const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

describe.skipIf(!enabled)("playbook source access on PostgreSQL", () => {
  test("saving a run once repeats its answer only while its matter is open to the caller", async () => {
    const url = process.env["DATABASE_URL"] ?? panic("DATABASE_URL required");
    await withGatedTestClients(url, async ({ openClient }) => {
      const { db } = openClient();
      const { db: authorizationDb } = openClient();
      const organizationId = mintAuthProviderId<"organization">();
      const userId = mintAuthProviderId<"user">();
      const workspaceId = createSafeId<"workspace">();
      const runId = createSafeId<"documentReviewRun">();
      await db.insert(user).values({
        id: userId,
        name: "Review reader",
        email: `${userId}@example.test`,
      });
      await db.insert(organization).values({
        id: organizationId,
        name: "Review organization",
        slug: organizationId,
        createdAt: new Date(),
      });
      try {
        await recordNewOrganizationAccessState(db, {
          organizationId,
          now: new Date(),
        });
        await db.insert(member).values({
          id: mintAuthProviderIdValue(),
          organizationId,
          userId,
          role: "member",
          createdAt: new Date(),
        });
        await db.insert(workspaces).values({
          id: workspaceId,
          organizationId,
          name: "Review matter",
          reference: workspaceId,
        });
        await db.insert(workspaceMembers).values({ workspaceId, userId });
        // A review run belongs to the document it reviewed.
        const reviewedEntityId = createSafeId<"entity">();
        await db.insert(entities).values({
          id: reviewedEntityId,
          workspaceId,
          name: "Reviewed document",
          createdBy: userId,
        });
        await db.insert(documentReviewRuns).values({
          id: runId,
          organizationId,
          workspaceId,
          entityId: reviewedEntityId,
          fileFieldId: createSafeId<"field">(),
          entityVersionId: createSafeId<"entityVersion">(),
          contentSha256: "d".repeat(64),
          status: "completed",
          startedAt: new Date(),
          finishedAt: new Date(),
          basis: {
            perspective: { type: "neutral" },
            references: [],
            playbook: {
              definitionId: null,
              versionId: null,
              provenance: "ephemeral",
              definitionSnapshot: {
                name: "Review positions",
                positions: {
                  version: 3,
                  items: [
                    {
                      mode: "graded",
                      sourceId: Bun.randomUUIDv7(),
                      issue: "Notice period",
                      severity: "medium",
                      standard: {
                        source: "tiers",
                        tiers: {
                          acceptable: {
                            rules: [
                              {
                                id: Bun.randomUUIDv7(),
                                text: "At least thirty days notice.",
                              },
                            ],
                          },
                          fallback: { entries: [] },
                          notAcceptable: { rules: [] },
                        },
                      },
                      ask: {
                        mode: "manual",
                        question: "What is the notice period?",
                        content: { version: 1, type: "text" },
                      },
                      enabled: true,
                    },
                  ],
                },
                scope: null,
              },
            },
          },
        });
        const options = {
          organizationId,
          userId,
          serverValidatedWorkspaceIds: [],
        };
        const scopedDb = createMembershipScopedDb(markRlsDatabase(db), options);
        const safeDb = createMembershipSafeDb(markRlsDatabase(db), options);
        const authorizationScopedDb = createMembershipScopedDb(
          markRlsDatabase(authorizationDb),
          options,
        );
        const key = Bun.randomUUIDv7();
        const invoke = async (submissionKey: string | null) =>
          await createPlaybookFromRun.handler(
            createTestHandlerContext<
              Parameters<typeof createPlaybookFromRun.handler>[0]
            >({
              audit: async () => undefined,
              scopedDb,
              safeDb,
              session: { activeOrganizationId: organizationId },
              user: { id: userId },
              memberRole: sessionMemberRole("member"),
              body: { workspaceId, runId },
              query: {},
              params: {},
              route: "/v1/playbooks/from-run",
              getWorkspaceAccess: async (id: SafeId<"workspace">) => {
                const result = await authorizationScopedDb(
                  async (tx) =>
                    await tx.query.workspaces.findFirst({
                      where: { id: { eq: id } },
                      columns: { id: true, status: true },
                    }),
                );
                return result ?? null;
              },
              getActiveWorkspaceIds: async () => [workspaceId],
              request: new Request(
                "https://example.test/v1/playbooks/from-run",
                {
                  method: "POST",
                  headers:
                    submissionKey === null
                      ? {}
                      : { "Idempotency-Key": submissionKey },
                },
              ),
            }),
          );
        const playbookCount = async () =>
          await db.$count(
            playbookDefinitions,
            eq(playbookDefinitions.organizationId, organizationId),
          );
        const expectRefused = async (submissionKey: string | null) => {
          const refused = await invoke(submissionKey);
          expect(refused).toBeInstanceOf(HttpStatusResponse);
          if (!(refused instanceof HttpStatusResponse)) {
            panic("Expected current source access refusal");
          }
          expect(refused.code).toBe(404);
          expect(refused.response).toMatchObject({
            code: "not_found",
            message: "Review run not found",
          });
          expect(refused.response).not.toHaveProperty("id");
        };
        const created = await invoke(key);
        expect(created).toEqual({ id: expect.any(String) });
        const repeated = await invoke(key);
        expect(repeated).toBeInstanceOf(Response);
        if (!(repeated instanceof Response)) {
          panic("Expected the stored answer");
        }
        expect(await repeated.json()).toEqual(created);
        expect(await playbookCount()).toBe(1);

        const matter = eq(workspaces.id, workspaceId);
        await db.update(workspaces).set({ status: "archived" }).where(matter);
        await expectRefused(key);
        await db.update(workspaces).set({ status: "active" }).where(matter);
        await db
          .delete(workspaceMembers)
          .where(
            and(
              eq(workspaceMembers.workspaceId, workspaceId),
              eq(workspaceMembers.userId, userId),
            ),
          );
        for (const submissionKey of [key, Bun.randomUUIDv7(), null]) {
          await expectRefused(submissionKey);
        }
        expect(await playbookCount()).toBe(1);
      } finally {
        await db
          .delete(workspaces)
          .where(eq(workspaces.organizationId, organizationId));
        await deleteOrganizationsForTest(db, [organizationId]);
        await db.delete(user).where(eq(user.id, userId));
      }
    });
  });
});
