import { eq, isNotNull } from "drizzle-orm";
import { ok } from "node:assert";

import { styleSets } from "@/api/db/schema";
import remove from "@/api/handlers/style-sets/delete";
import list from "@/api/handlers/style-sets/list";
import { isHttpStatusResponse } from "@/api/http/status";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { buildStyleSetKey } from "@/api/lib/style-sets";
import { withDefinitionWorkflow } from "@/api/tests/helpers/definition-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { seedMaterializedTemplate } from "@/api/tests/helpers/materialized-template";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  remove,
  "removing a style set twice hides it once, retaining both cleanup keys and independent templates",
  async (verify, databaseUrl) => {
    await withDefinitionWorkflow(
      databaseUrl,
      async (fixture) => {
        const { db, organizationId, actorUserId, context, events } = fixture;
        const { template, readTemplate } =
          await seedMaterializedTemplate(fixture);
        const styleSetId = createSafeId<"styleSet">();
        const siblingId = createSafeId<"styleSet">();
        const target = {
          id: styleSetId,
          name: "Contract",
          s3Key: buildStyleSetKey({ organizationId, styleSetId }),
          cleanupS3Key: buildStyleSetKey({ organizationId, styleSetId }),
        };
        const sibling = {
          id: siblingId,
          name: "Memo",
          s3Key: buildStyleSetKey({ organizationId, styleSetId: siblingId }),
          cleanupS3Key: null,
        };
        await db.insert(styleSets).values(
          [target, sibling].map((row) => ({
            ...row,
            organizationId,
            createdBy: actorUserId,
            fileName: `${row.name}.docx`,
            sizeBytes: 128,
          })),
        );
        const input = (
          role: "intern" | "owner",
          compete?: () => Promise<unknown>,
        ) =>
          createTestHandlerContext<Parameters<typeof remove.handler>[0]>({
            ...context(role, compete),
            params: { styleSetId },
          });
        const read = async () => {
          const audits = await events();
          const page = await list.handler(
            createTestHandlerContext<Parameters<typeof list.handler>[0]>({
              ...context("owner"),
              query: {},
            }),
          );
          ok(!isHttpStatusResponse(page));
          return {
            audits,
            visible: new Set(page.items.map((row) => row.id)),
            packages: new Set(
              await db
                .select({
                  id: styleSets.id,
                  name: styleSets.name,
                  s3Key: styleSets.s3Key,
                  cleanupS3Key: styleSets.cleanupS3Key,
                  deleted: isNotNull(styleSets.deletedAt),
                })
                .from(styleSets)
                .where(eq(styleSets.organizationId, organizationId)),
            ),
            templates: await readTemplate(),
          };
        };
        const retained = { ...sibling, deleted: false };
        const before = {
          audits: [],
          visible: new Set([styleSetId, siblingId]),
          packages: new Set([{ ...target, deleted: false }, retained]),
          templates: [template],
        };
        await verify({
          read,
          before,
          refused: input("intern"),
          refusal: {
            code: 403,
            response: { code: "forbidden", message: "Forbidden" },
          },
          retry: input(
            "owner",
            async () => await remove.handler(input("owner")),
          ),
          success: {},
          after: {
            ...before,
            visible: new Set([siblingId]),
            packages: new Set([{ ...target, deleted: true }, retained]),
            audits: [
              {
                userId: actorUserId,
                action: AUDIT_ACTION.DELETE,
                resourceType: AUDIT_RESOURCE_TYPE.STYLE_SET,
                resourceId: styleSetId,
              },
            ],
          },
        });
      },
      { scope: "organization", replay: "idempotent" },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
