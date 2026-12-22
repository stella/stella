import { eq } from "drizzle-orm";

import { entities, fields, properties } from "@/api/db/schema";
import renameEntity from "@/api/handlers/entities/rename";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { withEntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  renameEntity,
  "renaming a writable document after a read-only refusal keeps its file and title in sync",
  async (verify, databaseUrl) => {
    await withEntityWorkflow(
      databaseUrl,
      async ({
        context,
        workspaceId,
        userId,
        scopedDb,
        read,
        target,
        sibling,
        before,
      }) => {
        const original = "Draft.pdf";
        const renamed = "Agreement.pdf";
        const propertyId = createSafeId<"property">();
        const fieldId = createSafeId<"field">();
        const content = {
          version: 1 as const,
          type: "file" as const,
          id: createSafeId<"userFile">(),
          fileName: original,
          mimeType: "application/pdf",
          sizeBytes: 1,
          encrypted: false,
          sha256Hex: "a".repeat(64),
          pdfFileId: null,
        };
        const file = {
          entityVersionId: target.currentVersionId,
          propertyId,
          content,
        };
        await scopedDb(async (tx) => {
          await tx.insert(properties).values({
            id: propertyId,
            workspaceId,
            name: "Documents",
            status: "fresh",
            content: { version: 1, type: "file" },
            tool: { version: 1, type: "manual-input" },
          });
          await tx.insert(fields).values({ ...file, workspaceId, id: fieldId });
          await tx
            .update(entities)
            .set({ name: original })
            .where(eq(entities.id, target.id));
        });
        const input = (entityId: SafeId<"entity">) => {
          const base = context(
            new Request(
              `https://example.test/v1/entities/${workspaceId}/rename`,
              { method: "PATCH" },
            ),
            "/v1/entities/:workspaceId/rename",
          );
          const session = {
            ...base.session,
            grantedScopes: ["stella:documents_write"],
          };
          return createTestHandlerContext<
            Parameters<typeof renameEntity.handler>[0]
          >({
            ...base,
            session,
            body: { entityId, name: renamed },
          });
        };
        const expected = (name: string) => ({
          ...before,
          names: new Set([
            { id: target.id, name },
            { id: sibling.id, name: "Read fixture row" },
          ]),
          fields: new Set([
            ...before.fields,
            { ...file, content: { ...content, fileName: name } },
          ]),
        });
        await verify({
          read: async () => ({
            ...(await read()),
            names: await scopedDb(
              async (tx) =>
                new Set(
                  await tx
                    .select({ id: entities.id, name: entities.name })
                    .from(entities)
                    .where(eq(entities.workspaceId, workspaceId)),
                ),
            ),
          }),
          before: expected(original),
          refused: input(sibling.id),
          refusal: { code: 409, response: { message: "Entity is read-only" } },
          retry: input(target.id),
          success: {
            entityId: target.id,
            name: renamed,
            file: { fieldId, fileName: renamed },
          },
          after: {
            ...expected(renamed),
            events: [
              { action: AUDIT_ACTION.UPDATE, resourceId: target.id, userId },
            ],
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
