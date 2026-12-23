import { eq } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { auditLogs } from "@/api/db/schema";
import compareDocuments from "@/api/handlers/documents/compare";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import {
  ORIGINAL_TERM,
  readRedline,
  REVISED_TERM,
  seedComparedDocument,
} from "@/api/tests/helpers/document-compare-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { templateFillFixture } from "@/api/tests/helpers/template-fill-workflow";
import { testWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testWriteWorkflow(
  compareDocuments,
  "a revision is compared with the version before it, past a saved comparison",
  async (verify, withStorage) => {
    await withStorage(
      async ({ context, store, organizationId, userId, workspaceId }) => {
        const { documentId, propertyId, original, revision } =
          await seedComparedDocument({
            scopedDb: context.scopedDb,
            store,
            organizationId,
            workspaceId,
          });
        const seeded = new Set(store.objects.keys());
        const request = (targetVersionId: typeof original) =>
          createTestHandlerContext<
            Parameters<typeof compareDocuments.handler>[0]
          >({
            ...context,
            params: { workspaceId, documentId },
            body: {
              filePropertyId: propertyId,
              selection: { type: "previous", targetVersionId },
              mode: "strict",
              granularity: "word",
              baseTrackedChanges: "accept",
              targetTrackedChanges: "accept",
              output: { type: "download" },
            },
          });
        const redline = {
          rejected: [ORIGINAL_TERM],
          accepted: [REVISED_TERM],
        };
        await verify({
          read: async () => ({
            redlines: await Promise.all(
              [...store.objects]
                .filter(([key]) => !seeded.has(key))
                .map(async ([, { bytes }]) => await readRedline(bytes)),
            ),
            events: await context.scopedDb(
              async (tx) =>
                await tx
                  .select({ action: auditLogs.action })
                  .from(auditLogs)
                  .where(eq(auditLogs.resourceId, original)),
            ),
          }),
          before: { redlines: [], events: [] },
          refused: request(original),
          refusal: {
            code: 409,
            response: {
              code: "previous_version_not_found",
              message: "The target version has no previous version",
            },
          },
          retry: request(revision),
          delivery: {
            metadata: {
              organizationId,
              userId,
              rights: {
                permissions: { entity: ["update"] },
                featureId: null,
                scopes: ["stella:documents_write"],
              },
              workspaceId,
              fileName: "Agreement redline.docx",
              contentType: DOCX_MIME_TYPE,
              comparison: {
                status: "downloadable",
                baseVersionId: original,
                targetVersionId: revision,
                changes: [
                  {
                    kind: "replace",
                    before: ORIGINAL_TERM,
                    after: REVISED_TERM,
                    location: { story: { type: "main" } },
                  },
                ],
                verification: { status: "verified" },
                unsupported: [],
                compatibility: { status: "standard-ooxml" },
              },
            },
            readContents: readRedline,
            expectedContents: redline,
          },
          after: {
            redlines: [redline],
            events: [{ action: AUDIT_ACTION.EXECUTE }],
          },
        });
      },
    );
  },
  templateFillFixture("download"),
);
