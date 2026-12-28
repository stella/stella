import { setSystemTime } from "bun:test";
import { eq } from "drizzle-orm";
import { deepStrictEqual } from "node:assert";
import * as v from "valibot";

import { auditLogs, clauses, clauseVariants } from "@/api/db/schema";
import updateVariant from "@/api/handlers/clauses/variants/update";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { withClauseWorkflow } from "@/api/tests/helpers/clause-workflow";
import { withOverlappingWrites } from "@/api/tests/helpers/definition-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  updateVariant,
  "a variant edit stays with its clause and retains the template snapshot and clause history",
  async (verify, databaseUrl) => {
    await withClauseWorkflow(
      databaseUrl,
      async ({ context, actorUserId, read, before, target, sibling, link }) => {
        const id = link.clauseVariantId;
        const newLabel = "Extended";
        const newBody = [{ text: "Eighteen months." }];
        const input = (clauseId: typeof target.id) =>
          createTestHandlerContext<Parameters<typeof updateVariant.handler>[0]>(
            {
              ...context(
                "owner",
                new Request(
                  `https://example.test/v1/clauses/${clauseId}/variants/${id}`,
                  { method: "POST" },
                ),
              ),
              params: { clauseId, variantId: id },
              body: v.parse(updateVariant.config.body, {
                expectedUpdatedAt: target.updatedAt.toISOString(),
                label: newLabel,
                body: newBody,
              }),
            },
          );
        const updatedAt = new Date("2026-01-02T10:00:00Z");
        setSystemTime(updatedAt);
        try {
          await verify({
            read,
            before,
            refused: input(sibling.id),
            refusal: { code: 404, response: { message: "Variant not found" } },
            retry: input(target.id),
            success: { id, label: newLabel, updatedAt, sortOrder: 0 },
            after: {
              ...before,
              variants: [
                { id, clauseId: target.id, label: newLabel, body: newBody },
              ],
              events: [
                {
                  userId: actorUserId,
                  action: AUDIT_ACTION.UPDATE,
                  resourceType: AUDIT_RESOURCE_TYPE.CLAUSE_VARIANT,
                  resourceId: id,
                },
              ],
            },
          });
        } finally {
          setSystemTime();
        }
        await withOverlappingWrites(
          databaseUrl,
          async ({
            context: editContext,
            db,
            organizationId,
            actorUserId: editorId,
            pending,
          }) => {
            const clauseId = createSafeId<"clause">();
            const variantId = createSafeId<"clauseVariant">();
            const body = [{ text: "Twelve months." }];
            await db.insert(clauses).values({
              id: clauseId,
              organizationId,
              createdBy: editorId,
              title: "Duration",
              body,
            });
            await db.insert(clauseVariants).values({
              id: variantId,
              clauseId,
              organizationId,
              label: "Original",
              updatedAt: target.updatedAt,
              body,
            });
            const edit = async (
              label: string,
              compete?: () => Promise<unknown>,
            ) =>
              await updateVariant.handler(
                createTestHandlerContext<
                  Parameters<typeof updateVariant.handler>[0]
                >({
                  ...editContext(
                    "owner",
                    compete,
                    new Request(
                      `https://example.test/v1/clauses/${clauseId}/variants/${variantId}`,
                      { method: "POST" },
                    ),
                  ),
                  params: { clauseId, variantId },
                  body: v.parse(updateVariant.config.body, {
                    label,
                    expectedUpdatedAt: target.updatedAt.toISOString(),
                  }),
                }),
              );
            await edit("First", async () => await edit("Second"));
            await Promise.all(pending);
            const events = await db
              .select({ changes: auditLogs.changes })
              .from(auditLogs)
              .where(eq(auditLogs.resourceId, variantId));
            deepStrictEqual(
              new Set(events),
              new Set([
                { changes: { label: { old: "Original", new: "First" } } },
              ]),
            );
            deepStrictEqual(
              await db
                .select({
                  label: clauseVariants.label,
                  body: clauseVariants.body,
                })
                .from(clauseVariants)
                .where(eq(clauseVariants.id, variantId)),
              [{ label: "First", body }],
            );
          },
        );
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
