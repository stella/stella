import { setSystemTime } from "bun:test";
import { and, eq } from "drizzle-orm";
import { deepStrictEqual, ok } from "node:assert";
import * as v from "valibot";

import { auditLogs, templates } from "@/api/db/schema";
import listTemplates from "@/api/handlers/templates/list";
import updateTemplate from "@/api/handlers/templates/update";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withLibraryActors } from "@/api/tests/helpers/library-actors";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  updateTemplate,
  "replaying a template rename preserves one edit and the library lists its normalized metadata",
  async (verify, databaseUrl) => {
    await withLibraryActors(
      databaseUrl,
      async ({ scope, context, organizationId, actorUserId }) => {
        const template = (name: string) => ({
          id: createSafeId<"template">(),
          name,
          fileName: `${name}.docx`,
          currentVersion: 3,
          fieldCount: 2,
          tags: ["Draft"],
          languages: ["en"],
          whenToUse: "Drafting",
          whenNotToUse: "Renewals",
          updatedAt: new Date("2026-01-02T09:00:00Z"),
          updatedBy: null,
        });
        const target = template("Lease");
        const sibling = template("Notice");
        await scope(async (tx) => {
          await tx.insert(templates).values(
            [target, sibling].map((row) => ({
              ...row,
              organizationId,
              createdBy: actorUserId,
              sizeBytes: 1,
              s3Key: `${organizationId}/templates/${row.id}.docx`,
            })),
          );
        });
        const url = "https://example.test/v1/templates";
        const input = (role: "intern" | "owner", version = target.updatedAt) =>
          createTestHandlerContext<
            Parameters<typeof updateTemplate.handler>[0]
          >({
            ...context(
              role,
              new Request(`${url}/${target.id}`, { method: "POST" }),
            ),
            params: { templateId: target.id },
            body: v.parse(updateTemplate.config.body, {
              expectedUpdatedAt: version.toISOString(),
              name: "Commercial lease",
              tags: [" Lease ", "Lease"],
              languages: ["EN-gb", "cs", "en"],
              whenToUse: "  ",
              whenNotToUse: " Renewals ",
            }),
          });
        const updatedAt = new Date("2026-01-02T10:00:00Z");
        const renamed = {
          ...target,
          name: "Commercial lease",
          tags: ["Lease"],
          languages: ["en", "cs"],
          whenToUse: null,
          updatedAt,
          updatedBy: actorUserId,
        };
        const events = and(
          eq(auditLogs.organizationId, organizationId),
          eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.TEMPLATE),
        );
        let requestTime = updatedAt;
        try {
          await verify({
            read: async () =>
              await scope(async (tx) => ({
                rows: new Set(
                  await tx
                    .select({
                      id: templates.id,
                      name: templates.name,
                      fileName: templates.fileName,
                      currentVersion: templates.currentVersion,
                      fieldCount: templates.fieldCount,
                      tags: templates.tags,
                      languages: templates.languages,
                      whenToUse: templates.whenToUse,
                      whenNotToUse: templates.whenNotToUse,
                      updatedAt: templates.updatedAt,
                      updatedBy: templates.updatedBy,
                    })
                    .from(templates)
                    .where(eq(templates.organizationId, organizationId)),
                ),
                events: await tx
                  .select({
                    actor: auditLogs.userId,
                    action: auditLogs.action,
                    id: auditLogs.resourceId,
                  })
                  .from(auditLogs)
                  .where(events),
              })),
            before: { rows: new Set([target, sibling]), events: [] },
            refused: input("intern"),
            refusal: {
              code: 403,
              response: { code: "forbidden", message: "Forbidden" },
            },
            retry: () => {
              const version =
                requestTime === updatedAt ? target.updatedAt : updatedAt;
              setSystemTime(requestTime);
              requestTime = new Date("2026-01-02T10:05:00Z");
              return input("owner", version);
            },
            replay: "same-success",
            success: {
              id: target.id,
              name: renamed.name,
              fieldCount: target.fieldCount,
              updatedAt,
            },
            after: {
              rows: new Set([renamed, sibling]),
              events: [
                {
                  actor: actorUserId,
                  action: AUDIT_ACTION.UPDATE,
                  id: target.id,
                },
              ],
            },
          });
        } finally {
          setSystemTime();
        }
        const changes = await scope(
          async (tx) =>
            await tx
              .select({ changes: auditLogs.changes })
              .from(auditLogs)
              .where(events),
        );
        deepStrictEqual(changes, [
          {
            changes: {
              name: { old: target.name, new: renamed.name },
              tags: { old: target.tags, new: renamed.tags },
              languages: { old: target.languages, new: renamed.languages },
              whenToUse: { old: target.whenToUse, new: null },
            },
          },
        ]);
        const page = await listTemplates.handler(
          createTestHandlerContext<Parameters<typeof listTemplates.handler>[0]>(
            {
              ...context("owner", new Request(url)),
              query: {},
            },
          ),
        );
        ok("items" in page);
        const item = page.items.find((row) => row.id === target.id);
        ok(item);
        deepStrictEqual(item.name, renamed.name);
        deepStrictEqual(item.tags, renamed.tags);
        deepStrictEqual(item.languages, renamed.languages);
        deepStrictEqual(item.updatedAt, updatedAt);
        deepStrictEqual(item.updatedBy?.id, actorUserId);
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
