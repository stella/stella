import { setSystemTime } from "bun:test";
import { eq } from "drizzle-orm";
import { deepStrictEqual, ok } from "node:assert";
import * as v from "valibot";

import { styleSets } from "@/api/db/schema";
import list from "@/api/handlers/style-sets/list";
import rename from "@/api/handlers/style-sets/update";
import { isHttpStatusResponse } from "@/api/http/status";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { buildStyleSetKey } from "@/api/lib/style-sets";
import { withOverlappingWrites } from "@/api/tests/helpers/definition-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  rename,
  "overlapping and repeated renames keep one edit, its export name and library position",
  async (verify, databaseUrl) => {
    await withOverlappingWrites(
      databaseUrl,
      async ({ db, organizationId, actorUserId, context, events, pending }) => {
        const createdAt = new Date("2026-01-02T09:00:00Z");
        const style = (name: string, updatedAt: Date) => ({
          id: createSafeId<"styleSet">(),
          name,
          fileName: `${name}.docx`,
          sizeBytes: 128,
          createdAt,
          updatedAt,
        });
        const target = style("Contract", createdAt);
        const sibling = style("Memo", new Date("2026-01-02T10:03:00Z"));
        const targetKey = buildStyleSetKey({
          organizationId,
          styleSetId: target.id,
        });
        const siblingKey = buildStyleSetKey({
          organizationId,
          styleSetId: sibling.id,
        });
        const initial = { ...target, s3Key: targetKey, updatedBy: null };
        const retained = { ...sibling, s3Key: siblingKey, updatedBy: null };
        await db.insert(styleSets).values(
          [initial, retained].map((row) => ({
            ...row,
            organizationId,
            createdBy: actorUserId,
          })),
        );
        const updatedAt = new Date(createdAt.getTime() + 1);
        const renamed = {
          ...target,
          name: "Firm contract",
          fileName: "Firm contract.docx",
          updatedAt,
        };
        const url = "https://example.test/v1/style-sets";
        const input = (
          role: "intern" | "owner",
          compete?: () => Promise<unknown>,
        ) =>
          createTestHandlerContext<Parameters<typeof rename.handler>[0]>({
            ...context(
              role,
              compete,
              new Request(`${url}/${target.id}`, { method: "POST" }),
            ),
            params: { styleSetId: target.id },
            body: v.parse(rename.config.body, { name: "  Firm contract  " }),
          });
        const read = async () => ({
          audits: await events(),
          packages: new Set(
            await db
              .select({
                id: styleSets.id,
                name: styleSets.name,
                fileName: styleSets.fileName,
                sizeBytes: styleSets.sizeBytes,
                createdAt: styleSets.createdAt,
                updatedAt: styleSets.updatedAt,
                updatedBy: styleSets.updatedBy,
                s3Key: styleSets.s3Key,
              })
              .from(styleSets)
              .where(eq(styleSets.organizationId, organizationId)),
          ),
        });
        setSystemTime(createdAt);
        try {
          await verify({
            read,
            before: { audits: [], packages: new Set([initial, retained]) },
            refused: input("intern"),
            refusal: {
              code: 403,
              response: { code: "forbidden", message: "Forbidden" },
            },
            retry: () => {
              if (pending.length > 0) {
                setSystemTime(new Date("2026-01-02T10:05:00Z"));
                return input("owner");
              }
              return input(
                "owner",
                async () => await rename.handler(input("owner")),
              );
            },
            replay: "same-success",
            success: renamed,
            after: {
              audits: [
                {
                  userId: actorUserId,
                  action: AUDIT_ACTION.UPDATE,
                  resourceType: AUDIT_RESOURCE_TYPE.STYLE_SET,
                  resourceId: target.id,
                },
              ],
              packages: new Set([
                { ...renamed, s3Key: targetKey, updatedBy: actorUserId },
                retained,
              ]),
            },
          });
          deepStrictEqual(await Promise.all(pending), [renamed]);
        } finally {
          setSystemTime();
        }
        const page = await list.handler(
          createTestHandlerContext<Parameters<typeof list.handler>[0]>({
            ...context("owner", undefined, new Request(url)),
            query: {},
          }),
        );
        ok(!isHttpStatusResponse(page));
        deepStrictEqual(
          page.items.map(({ id, fileName, updatedBy }) => ({
            id,
            fileName,
            editor: updatedBy?.id,
          })),
          [
            { id: sibling.id, fileName: sibling.fileName, editor: undefined },
            { id: target.id, fileName: renamed.fileName, editor: actorUserId },
          ],
        );
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
