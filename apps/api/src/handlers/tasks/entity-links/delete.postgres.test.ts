import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { deepStrictEqual } from "node:assert";

import { auditLogs, entities, entityLinks } from "@/api/db/schema";
import { createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import deleteEntityLink from "@/api/handlers/tasks/entity-links/delete";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { TASK_LINK_AUDIT_CHANGE } from "@/api/lib/tasks/entity-link-audit";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { pauseBeforeWrite } from "@/api/tests/helpers/lock-then-write-race";
import { withTaskWorkflow } from "@/api/tests/helpers/task-workflow";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";

const databaseUrl = process.env["DATABASE_URL"] ?? "";

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "task links on PostgreSQL",
  () => {
    test.each(["delete", "lock", "non-task"] as const)(
      "task link removal checks the affected row (%s)",
      async (operation) => {
        await withTaskWorkflow(
          databaseUrl,
          async ({
            workspaceId,
            userId,
            writable,
            locked,
            before,
            read,
            context,
            scopedDb,
          }) => {
            const { task, link } = writable;
            const input = (linkId: SafeId<"entityLink">) =>
              createTestHandlerContext<
                Parameters<typeof deleteEntityLink.handler>[0]
              >({
                ...context(
                  new Request(
                    `https://example.test/v1/tasks/${workspaceId}/links`,
                    { method: "DELETE" },
                  ),
                  "/v1/tasks/:workspaceId/links",
                ),
                body: { linkId },
              });

            if (operation === "non-task") {
              const other =
                [...before.entities].find(
                  (row) =>
                    row.kind === "document" && row.id !== link.targetEntityId,
                ) ?? panic("Missing sibling document");
              const pair = {
                id: createSafeId<"entityLink">(),
                sourceEntityId: link.targetEntityId,
                targetEntityId: other.id,
                linkType: "related",
              };
              await scopedDb(async (tx) => {
                await tx.insert(entityLinks).values({ ...pair, workspaceId });
              });
              expect(
                await deleteEntityLink.handler(input(pair.id)),
              ).toMatchObject({
                code: 400,
                response: { message: "This endpoint only manages task links" },
              });
              deepStrictEqual(await read(), {
                ...before,
                links: new Set([...before.links, pair]),
              });
              return;
            }
            await withGatedTestClients(databaseUrl, async ({ openClient }) => {
              const delayed = input(link.id);
              const contender = createScopedDb(
                markRlsDatabase(openClient().db),
                [workspaceId],
                delayed.session.activeOrganizationId,
                userId,
              );
              const commitFirst = async () => {
                if (operation === "delete") {
                  expect(
                    await deleteEntityLink.handler(input(link.id)),
                  ).toEqual({ success: true });
                } else {
                  await scopedDb(async (tx) => {
                    await tx
                      .update(entities)
                      .set({ readOnly: true })
                      .where(eq(entities.id, task.id));
                  });
                }
              };
              const result = await deleteEntityLink.handler({
                ...delayed,
                safeDb: toSafeDbMock(
                  async (run) =>
                    await contender(
                      async (tx) =>
                        await run(
                          pauseBeforeWrite(tx, entityLinks, commitFirst),
                        ),
                    ),
                ),
              });
              if (operation === "lock") {
                expect(result).toMatchObject({
                  code: 409,
                  response: { message: "Task is read-only" },
                });
                deepStrictEqual(await read(), {
                  ...before,
                  entities: new Set(
                    [...before.entities].map((row) =>
                      row.id === task.id ? { ...row, readOnly: true } : row,
                    ),
                  ),
                });
                return;
              }
              expect(result).toMatchObject({
                code: 404,
                response: { message: "Link not found" },
              });
              deepStrictEqual(await read(), {
                ...before,
                links: new Set([locked.link]),
                events: [
                  { action: AUDIT_ACTION.UPDATE, resourceId: task.id, userId },
                ],
              });
              const events = await scopedDb(
                async (tx) =>
                  await tx
                    .select({ metadata: auditLogs.metadata })
                    .from(auditLogs)
                    .where(eq(auditLogs.workspaceId, workspaceId)),
              );
              expect(events).toHaveLength(1);
              expect(events.at(0)?.metadata).toMatchObject({
                kind: "task",
                change: TASK_LINK_AUDIT_CHANGE.REMOVED,
                linkId: link.id,
                sourceEntityId: link.sourceEntityId,
                targetEntityId: link.targetEntityId,
              });
            });
          },
        );
      },
    );
  },
);
