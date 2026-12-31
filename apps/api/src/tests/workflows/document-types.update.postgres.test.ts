import { eq } from "drizzle-orm";
import * as v from "valibot";

import { auditLogs, documentTypes } from "@/api/db/schema";
import update from "@/api/handlers/document-types/update";
import { createSafeId } from "@/api/lib/branded-types";
import { withEntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  update,
  "a label change keeps the document type key and its position in the taxonomy",
  async (verify, databaseUrl) => {
    await withEntityWorkflow(
      databaseUrl,
      async ({ database, context, organizationId }) => {
        const id = createSafeId<"documentType">();
        const original = { id, key: "lease", label: "Lease", sortOrder: 3 };
        await database
          .insert(documentTypes)
          .values({ ...original, organizationId });
        const read = async () => ({
          types: await database
            .select({
              id: documentTypes.id,
              key: documentTypes.key,
              label: documentTypes.label,
              sortOrder: documentTypes.sortOrder,
            })
            .from(documentTypes)
            .where(eq(documentTypes.id, id)),
          writes: await database.$count(
            auditLogs,
            eq(auditLogs.resourceId, id),
          ),
        });
        const input = (label: string) =>
          createTestHandlerContext<Parameters<typeof update.handler>[0]>({
            ...context(
              new Request(`https://example.test/v1/document-types/${id}`, {
                method: "PATCH",
              }),
              "/v1/document-types/:documentTypeId",
            ),
            params: { documentTypeId: id },
            body: v.parse(update.config.body, { label }),
          });
        const renamed = { ...original, label: "Tenancy" };
        await verify({
          read,
          before: { types: [original], writes: 0 },
          refused: input(" "),
          refusal: { code: 400, response: { message: "Label is required" } },
          retry: input(" Tenancy "),
          success: renamed,
          after: { types: [renamed], writes: 1 },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
