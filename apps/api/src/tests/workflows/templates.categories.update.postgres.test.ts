import { setSystemTime } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import { auditLogs, templateCategories } from "@/api/db/schema";
import updateCategory from "@/api/handlers/templates/categories/update";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { TREE_PARENT_CYCLE_ERROR_CODE } from "@/api/lib/db/tree-parent-guard";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withLibraryActors } from "@/api/tests/helpers/library-actors";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  updateCategory,
  "moving a template category rejects a descendant and promotes the intact subtree to root",
  async (verify, databaseUrl) => {
    await withLibraryActors(
      databaseUrl,
      async ({ scope, context, organizationId, actorUserId }) => {
        const category = (
          name: string,
          parentId: SafeId<"templateCategory"> | null,
        ) => ({
          id: createSafeId<"templateCategory">(),
          name,
          parentId,
          description: `${name} agreements`,
          sortOrder: 3,
          updatedAt: new Date("2026-01-02T09:00:00Z"),
        });
        const parent = category("Contracts", null);
        const target = category("Services", parent.id);
        const child = category("Extensions", target.id);
        const leaf = category("Renewals", child.id);
        const rows = [parent, target, child, leaf];
        await scope(async (tx) => {
          await tx
            .insert(templateCategories)
            .values(rows.map((row) => ({ ...row, organizationId })));
        });
        const input = (parentId: typeof target.parentId) =>
          createTestHandlerContext<
            Parameters<typeof updateCategory.handler>[0]
          >({
            ...context(
              "owner",
              new Request(
                `https://example.test/v1/template-categories/${target.id}`,
                { method: "POST" },
              ),
            ),
            params: { categoryId: target.id },
            body: v.parse(updateCategory.config.body, {
              parentId,
              sortOrder: 0,
            }),
          });
        const updatedAt = new Date("2026-01-02T10:00:00Z");
        const moved = { ...target, parentId: null, sortOrder: 0, updatedAt };
        setSystemTime(updatedAt);
        try {
          await verify({
            read: async () =>
              await scope(async (tx) => ({
                categories: new Set(
                  await tx
                    .select({
                      id: templateCategories.id,
                      parentId: templateCategories.parentId,
                      name: templateCategories.name,
                      description: templateCategories.description,
                      sortOrder: templateCategories.sortOrder,
                      updatedAt: templateCategories.updatedAt,
                    })
                    .from(templateCategories)
                    .where(
                      eq(templateCategories.organizationId, organizationId),
                    ),
                ),
                events: await tx
                  .select({
                    action: auditLogs.action,
                    resourceId: auditLogs.resourceId,
                    userId: auditLogs.userId,
                    kind: sql<string | null>`${auditLogs.metadata} ->> 'kind'`,
                  })
                  .from(auditLogs)
                  .where(
                    and(
                      eq(auditLogs.organizationId, organizationId),
                      eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.TEMPLATE),
                    ),
                  ),
              })),
            before: { categories: new Set(rows), events: [] },
            refused: input(leaf.id),
            refusal: {
              code: 400,
              response: {
                code: TREE_PARENT_CYCLE_ERROR_CODE,
                message: "Cannot create circular category hierarchy",
              },
            },
            retry: input(null),
            success: moved,
            after: {
              categories: new Set([parent, moved, child, leaf]),
              events: [
                {
                  action: AUDIT_ACTION.UPDATE,
                  resourceId: target.id,
                  userId: actorUserId,
                  kind: "template-category",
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
