import { and, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import { auditLogs, templateCategories, templates } from "@/api/db/schema";
import removeCategory from "@/api/handlers/templates/categories/delete";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withLibraryActors } from "@/api/tests/helpers/library-actors";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  removeCategory,
  "removing a template category promotes its child and unfiles only direct templates",
  async (verify, databaseUrl) => {
    await withLibraryActors(
      databaseUrl,
      async ({ scope, context, organizationId, actorUserId }) => {
        const category = (
          name: string,
          parentId: SafeId<"templateCategory"> | null,
        ) => ({ name, parentId, id: createSafeId<"templateCategory">() });
        const parent = category("Contracts", null);
        const target = category("Services", parent.id);
        const child = category("Renewals", target.id);
        const template = (
          name: string,
          categoryId: SafeId<"templateCategory">,
        ) => ({ name, categoryId, id: createSafeId<"template">() });
        const direct = template("Order", target.id);
        const nested = template("Extension", child.id);
        await scope(async (tx) => {
          await tx.insert(templateCategories).values(
            [parent, target, child].map((row) => ({
              ...row,
              organizationId,
            })),
          );
          await tx.insert(templates).values(
            [direct, nested].map((row) => ({
              ...row,
              organizationId,
              fileName: `${row.name}.docx`,
              s3Key: `${organizationId}/templates/${row.id}.docx`,
              sizeBytes: 1,
              createdBy: actorUserId,
            })),
          );
        });
        const input = (role: "intern" | "owner") =>
          createTestHandlerContext<
            Parameters<typeof removeCategory.handler>[0]
          >({
            ...context(role),
            params: v.parse(removeCategory.config.params, {
              categoryId: target.id,
            }),
          });
        await verify({
          read: async () =>
            await scope(async (tx) => ({
              categories: new Set(
                await tx
                  .select({
                    id: templateCategories.id,
                    name: templateCategories.name,
                    parentId: templateCategories.parentId,
                  })
                  .from(templateCategories)
                  .where(eq(templateCategories.organizationId, organizationId)),
              ),
              files: new Set(
                await tx
                  .select({
                    id: templates.id,
                    name: templates.name,
                    categoryId: templates.categoryId,
                  })
                  .from(templates)
                  .where(eq(templates.organizationId, organizationId)),
              ),
              events: await tx
                .select({
                  action: auditLogs.action,
                  resourceId: auditLogs.resourceId,
                  userId: auditLogs.userId,
                  kind: sql<string | null>`${auditLogs.metadata} ->> 'kind'`,
                  reparentedTo: sql<
                    string | null
                  >`${auditLogs.metadata} ->> 'reparentedTo'`,
                })
                .from(auditLogs)
                .where(
                  and(
                    eq(auditLogs.organizationId, organizationId),
                    eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.TEMPLATE),
                  ),
                ),
            })),
          before: {
            categories: new Set([parent, target, child]),
            files: new Set([direct, nested]),
            events: [],
          },
          refused: input("intern"),
          refusal: {
            code: 403,
            response: { code: "forbidden", message: "Forbidden" },
          },
          retry: input("owner"),
          success: {},
          after: {
            categories: new Set([parent, { ...child, parentId: parent.id }]),
            files: new Set([{ ...direct, categoryId: null }, nested]),
            events: [
              {
                action: AUDIT_ACTION.DELETE,
                resourceId: target.id,
                userId: actorUserId,
                kind: "template-category",
                reparentedTo: parent.id,
              },
            ],
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
