import * as v from "valibot";

import renameType from "@/api/handlers/document-types/update";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { withStoredDocumentTypes } from "@/api/tests/helpers/document-type-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  renameType,
  "a rename stores the new label, keeps the type's key and leaves the other type as it was",
  async (verify, databaseUrl) => {
    await withStoredDocumentTypes(
      databaseUrl,
      async ({
        userId,
        distribution,
        supplier: target,
        scopedDb,
        context,
        readTypes,
        readEvents,
      }) => {
        const label = "Supply agreement";
        const input = (documentTypeId: SafeId<"documentType">) =>
          createTestHandlerContext<Parameters<typeof renameType.handler>[0]>({
            ...context("PATCH", documentTypeId),
            body: v.parse(renameType.config.body, { label }),
          });
        await verify({
          read: async () =>
            await scopedDb(async (tx) => ({
              types: await readTypes(tx),
              events: await readEvents(tx),
            })),
          before: { types: new Set([distribution, target]), events: [] },
          refused: input(createSafeId<"documentType">()),
          refusal: {
            code: 404,
            response: { message: "Document type not found" },
          },
          retry: input(target.id),
          success: { ...target, label, sortOrder: 0 },
          after: {
            types: new Set([distribution, { ...target, label }]),
            events: [
              {
                userId,
                action: AUDIT_ACTION.UPDATE,
                resourceType: AUDIT_RESOURCE_TYPE.DOCUMENT_TYPE,
                resourceId: target.id,
                changes: { label: { old: target.label, new: label } },
              },
            ],
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
