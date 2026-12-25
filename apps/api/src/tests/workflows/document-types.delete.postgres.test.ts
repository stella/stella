import { eq } from "drizzle-orm";

import { playbookDefinitions } from "@/api/db/schema";
import deleteDocumentType from "@/api/handlers/document-types/delete";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { withStoredDocumentTypes } from "@/api/tests/helpers/document-type-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  deleteDocumentType,
  "a playbook protects its document type and the retry removes only the unused type",
  async (verify, databaseUrl) => {
    await withStoredDocumentTypes(
      databaseUrl,
      async ({
        db,
        organizationId,
        userId,
        distribution: referenced,
        supplier: target,
        scopedDb,
        context,
        readTypes,
        readEvents,
      }) => {
        const playbook = {
          id: createSafeId<"playbookDefinition">(),
          name: "Distribution review",
          scope: { documentTypeKey: referenced.key },
        };
        await db.insert(playbookDefinitions).values({
          ...playbook,
          organizationId,
          positions: { version: 3, items: [] },
        });
        const input = (documentTypeId: SafeId<"documentType">) =>
          createTestHandlerContext<
            Parameters<typeof deleteDocumentType.handler>[0]
          >(context("DELETE", documentTypeId));
        await verify({
          read: async () =>
            await scopedDb(async (tx) => ({
              types: await readTypes(tx),
              playbooks: await tx
                .select({
                  id: playbookDefinitions.id,
                  name: playbookDefinitions.name,
                  scope: playbookDefinitions.scope,
                })
                .from(playbookDefinitions)
                .where(eq(playbookDefinitions.organizationId, organizationId)),
              events: await readEvents(tx),
            })),
          before: {
            types: new Set([referenced, target]),
            playbooks: [playbook],
            events: [],
          },
          refused: input(referenced.id),
          refusal: {
            code: 409,
            response: {
              message:
                "In use by 1 playbook(s): Distribution review. Reassign them first.",
              retryable: false,
            },
          },
          retry: input(target.id),
          success: {},
          after: {
            types: new Set([referenced]),
            playbooks: [playbook],
            events: [
              {
                userId,
                action: AUDIT_ACTION.DELETE,
                resourceType: AUDIT_RESOURCE_TYPE.DOCUMENT_TYPE,
                resourceId: target.id,
                changes: {
                  deleted: {
                    old: { key: target.key, label: target.label },
                    new: null,
                  },
                },
              },
            ],
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
