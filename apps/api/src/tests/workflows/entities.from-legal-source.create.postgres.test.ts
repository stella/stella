import { extractDocxText } from "@stll/folio-core/server";

import create from "@/api/handlers/entities/from-legal-source/create";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { withAuthoredDocument } from "@/api/tests/helpers/authored-document-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { initialHeader } from "@/api/tests/helpers/letterhead-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  create,
  "a member can compile a legal draft into a branded document after a permission refusal",
  async (verify, databaseUrl) => {
    await withAuthoredDocument(
      databaseUrl,
      async ({
        context,
        workspaceId,
        read,
        readBytes,
        readStoredFieldId,
        seededIds,
      }) => {
        const request = (role: "external" | "owner") => {
          const base = context(
            new Request(
              `https://example.test/v1/entities/${workspaceId}/create-from-legal-source`,
              { method: "POST" },
            ),
            "/v1/entities/:workspaceId/create-from-legal-source",
          );
          const session = {
            ...base.session,
            grantedScopes: ["stella:documents_write"],
          };
          return createTestHandlerContext<Parameters<typeof create.handler>[0]>(
            {
              ...base,
              memberRole: sessionMemberRole(role),
              session,
              body: {
                name: "Notice",
                source:
                  "@title Delivery notice\n\n@clause Delivery\nSend written notice by post.\n\n@clause Receipt\nConfirm receipt within 10 days.",
              },
            },
          );
        };
        const fileName = "Notice.docx";
        await verify({
          read: async () => {
            const saved = [];
            for (const document of await read()) {
              const { paragraphs } = await extractDocxText(
                await readBytes(document.entityId),
              );
              saved.push({
                ...document,
                body: paragraphs
                  .filter(({ source }) => source === "body")
                  .map(({ text }) => text),
              });
            }
            return saved;
          },
          before: [],
          seededIds,
          refused: request("external"),
          refusal: {
            code: 403,
            response: { code: "forbidden", message: "Forbidden" },
          },
          retry: request("owner"),
          createdResponse: {
            idKey: "entityId",
            expected: (entityId) => {
              const href = `#stella-entity=${workspaceId}:${entityId}`;
              return {
                success: true,
                entityId,
                fileName,
                workspaceId,
                href,
                mention: `[${fileName}](${href})`,
              };
            },
            readStoredFieldId,
          },
          created: (entityId) => [
            {
              entityId,
              storedName: fileName,
              headers: [initialHeader],
              body: [
                "Delivery notice",
                "Delivery",
                "Send written notice by post.",
                "Receipt",
                "Confirm receipt within 10 days.",
              ],
            },
          ],
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
