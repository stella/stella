import { deepStrictEqual, ok, throws } from "node:assert";

import type {
  DocumentStarter,
  Stationery,
} from "@stll/api-contract/document-design";
import { readDocxZip } from "@stll/docx-core/zip";

import blank from "@/api/handlers/entities/blank-document/create";
import previewDesign from "@/api/handlers/style-sets/preview-design";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import {
  readAuthoredBody,
  withAuthoredDocument,
} from "@/api/tests/helpers/authored-document-workflow";
import { verifyCreatedDocument } from "@/api/tests/helpers/created-document";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  initialHeader,
  nextHeader,
  readHeaders,
} from "@/api/tests/helpers/letterhead-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  blank,
  "new blank documents, stored once even when sent twice, follow the current letterhead and saved documents keep the original",
  async (verify, databaseUrl) => {
    await withAuthoredDocument(
      databaseUrl,
      async ({
        context,
        workspaceId,
        read,
        readDocuments,
        readStoredFieldId,
        readBytes,
        seededIds,
        replace,
      }) => {
        const request = (body: {
          name: string;
          parentId?: SafeId<"entity">;
          applyLetterhead?: boolean;
          stationery?: Stationery;
          starter?: DocumentStarter;
        }) => {
          const base = context(
            new Request(
              `https://example.test/v1/entities/${workspaceId}/blank-document`,
              { method: "PUT" },
            ),
            "/v1/entities/:workspaceId/blank-document",
          );
          const session = {
            ...base.session,
            grantedScopes: ["stella:documents_write"],
          };
          return createTestHandlerContext<Parameters<typeof blank.handler>[0]>({
            ...base,
            session,
            body,
          });
        };
        const name = "Original notice";
        const fileName = `${name}.docx`;
        await verify({
          read,
          before: [],
          seededIds,
          refused: request({ name, parentId: createSafeId<"entity">() }),
          refusal: {
            code: 404,
            response: { message: "Not found" },
          },
          retry: () => request({ name }),
          replay: "stored-response",
          createdResponse: {
            idKey: "entityId",
            expected: (entityId) => ({ entityId, fileName }),
            readStoredFieldId,
          },
          created: (entityId) => [
            {
              entityId,
              storedName: fileName,
              headers: [initialHeader],
              body: [""],
            },
          ],
        });
        const [original] = await readDocuments();
        ok(original);
        await replace();
        const plain = await blank.handler(
          request({ name: "Plain notice", applyLetterhead: false }),
        );
        ok("fieldId" in plain);
        const design = {
          stationery: { type: "organization" },
          starter: {
            cover: { title: "Linden Quay notice" },
            body: {
              kind: "outline",
              heading: "Deliveries",
              subheading: "Deadlines",
              paragraph: "Deliver before noon.",
            },
          },
        } as const;
        const path = "/v1/style-sets/preview-design";
        const preview = await previewDesign.handler(
          createTestHandlerContext<Parameters<typeof previewDesign.handler>[0]>(
            {
              ...context(
                new Request(`https://example.test${path}`, { method: "POST" }),
                path,
              ),
              memberRole: sessionMemberRole("member"),
              body: { ...design, styleSetId: null },
            },
          ),
        );
        ok(preview instanceof Response);
        const rendered = new Uint8Array(await preview.arrayBuffer());
        deepStrictEqual(await readHeaders(rendered), [nextHeader]);
        const expectedBody = [
          design.starter.cover.title,
          design.starter.body.heading,
          design.starter.body.subheading,
          design.starter.body.paragraph,
        ];
        deepStrictEqual(await readAuthoredBody(rendered), expectedBody);
        const branded = await blank.handler(
          request({ name: "New notice", ...design }),
        );
        ok("fieldId" in branded);
        for (const bytes of [rendered, await readBytes(branded.entityId)]) {
          const xml = await (
            await readDocxZip(bytes)
          )
            .entry("word/document.xml")
            ?.text();
          ok(xml?.includes("<w:numPr>"));
        }
        const saved = await readDocuments();
        deepStrictEqual(saved.length, 3);
        deepStrictEqual(
          saved.find((row) => row.entityId === original.entityId),
          original,
        );
        verifyCreatedDocument(saved, plain, {
          storedName: "Plain notice.docx",
          headers: [],
          body: [""],
        });
        const expected = {
          storedName: "New notice.docx",
          headers: [nextHeader],
          body: expectedBody,
        };
        verifyCreatedDocument(saved, branded, expected);
        throws(
          () =>
            verifyCreatedDocument(
              saved,
              { ...branded, fieldId: plain.fieldId },
              expected,
            ),
          /returned field belongs to another document/u,
        );
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
