import { setSystemTime } from "bun:test";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { clauses } from "@/api/db/schema";
import restoreVersion from "@/api/handlers/clauses/versions/restore";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { withClauseWorkflow } from "@/api/tests/helpers/clause-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  restoreVersion,
  "a restored version becomes the next one, and a template keeps the version it linked",
  async (verify, databaseUrl) => {
    await withClauseWorkflow(
      databaseUrl,
      async ({
        context,
        db,
        actorUserId,
        read,
        before: seeded,
        target,
        link,
      }) => {
        const working = [{ text: "Two years." }];
        await db
          .update(clauses)
          .set({ body: working, updatedAt: target.updatedAt })
          .where(eq(clauses.id, target.id));
        const before = {
          ...seeded,
          clauses: {
            ...seeded.clauses,
            [target.id]: {
              ...target,
              body: working,
              updatedAt: new Date(target.updatedAt.getTime() + 1),
            },
          },
        };
        const input = (versionId: typeof link.clauseVersionId) =>
          createTestHandlerContext<
            Parameters<typeof restoreVersion.handler>[0]
          >({
            ...context(
              "owner",
              new Request(
                `https://example.test/v1/clauses/${target.id}/versions/${versionId}/restore`,
                { method: "POST" },
              ),
            ),
            params: { clauseId: target.id, versionId },
            body: v.parse(restoreVersion.config.body, {
              expectedBody: working,
            }),
          });
        const updatedAt = new Date("2026-01-02T10:00:00Z");
        setSystemTime(updatedAt);
        try {
          await verify({
            // The restored version's own id is generated; its place in the
            // history is what the restore decides.
            read: async () => {
              const library = await read();
              return {
                ...library,
                versions: library.versions.map(({ id: _id, ...row }) => row),
              };
            },
            before: {
              ...before,
              versions: before.versions.map(({ id: _id, ...row }) => row),
            },
            refused: input(createSafeId<"clauseVersion">()),
            refusal: { code: 404, response: { message: "Version not found" } },
            retry: input(link.clauseVersionId),
            success: {
              id: target.id,
              currentVersion: 2,
              updatedAt,
              body: target.body,
              clauseWarnings: [],
            },
            after: {
              ...before,
              clauses: {
                ...before.clauses,
                [target.id]: {
                  ...target,
                  currentVersion: 2,
                  updatedAt,
                  updatedBy: actorUserId,
                },
              },
              versions: [
                { clauseId: target.id, version: 1, body: target.body },
                { clauseId: target.id, version: 2, body: target.body },
              ],
              events: [
                {
                  userId: actorUserId,
                  action: AUDIT_ACTION.UPDATE,
                  resourceType: AUDIT_RESOURCE_TYPE.CLAUSE,
                  resourceId: target.id,
                },
              ],
            },
          });
        } finally {
          setSystemTime();
        }
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
