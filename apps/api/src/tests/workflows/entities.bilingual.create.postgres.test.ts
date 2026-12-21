import { deepStrictEqual, ok } from "node:assert";
import * as slimdom from "slimdom";
import * as v from "valibot";

import { readDocxZip } from "@stll/docx-core/zip";

import bilingual from "@/api/handlers/entities/bilingual/create";
import blank from "@/api/handlers/entities/blank-document/create";
import { withAuthoredDocument } from "@/api/tests/helpers/authored-document-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  bilingual,
  "a bilingual copy starts with both columns intact and leaves the original unchanged",
  async (verify, databaseUrl) => {
    await withAuthoredDocument(
      databaseUrl,
      async ({
        workspaceId,
        context,
        readDocuments,
        readStoredFieldId,
        readBytes,
        seededIds,
      }) => {
        const seed = context(
          new Request(
            `https://example.test/v1/entities/${workspaceId}/blank-document`,
            { method: "PUT" },
          ),
          "/v1/entities/:workspaceId/blank-document",
        );
        const word =
          "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
        const lines = [
          "Supply terms",
          "Delivery",
          "Timing",
          "Deliver before noon.",
        ] as const;
        const session = {
          ...seed.session,
          grantedScopes: ["stella:documents_write"],
        };
        const source = await blank.handler(
          createTestHandlerContext<Parameters<typeof blank.handler>[0]>({
            ...seed,
            session,
            body: v.parse(blank.config.body, {
              name: "Supply terms",
              applyLetterhead: false,
              starter: {
                cover: { title: lines[0] },
                body: {
                  kind: "outline",
                  heading: lines[1],
                  subheading: lines[2],
                  paragraph: lines[3],
                },
              },
            }),
          }),
        );
        ok("fieldId" in source);
        const original = Uint8Array.from(await readBytes(source.entityId));
        const request = (targetLang: string) => {
          const base = context(
            new Request(
              `https://example.test/v1/entities/${workspaceId}/bilingual`,
              { method: "POST" },
            ),
            "/v1/entities/:workspaceId/bilingual",
          );
          return createTestHandlerContext<
            Parameters<typeof bilingual.handler>[0]
          >({
            ...base,
            session,
            body: v.parse(bilingual.config.body, {
              entityId: source.entityId,
              fieldId: source.fieldId,
              sourceLang: "en",
              targetLang,
            }),
          });
        };
        const read = async () => {
          deepStrictEqual(
            Uint8Array.from(await readBytes(source.entityId)),
            original,
          );
          const copies = [];
          for (const { entityId, storedName } of await readDocuments()) {
            if (entityId === source.entityId) {
              continue;
            }
            const zip = await readDocxZip(await readBytes(entityId));
            const xml = await zip.entry("word/document.xml")?.text();
            ok(xml);
            const document = slimdom.parseXmlDocument(xml);
            const cells = [...document.getElementsByTagNameNS(word, "tr")].map(
              (row) =>
                [...row.getElementsByTagNameNS(word, "tc")].map((cell) =>
                  [...cell.getElementsByTagNameNS(word, "t")]
                    .map((run) => run.textContent)
                    .join(""),
                ),
            );
            copies.push({ entityId, storedName, cells });
          }
          return copies;
        };
        const fileName = "Supply terms (EN-CS).docx";
        await verify({
          read,
          before: [],
          seededIds: [...seededIds, source.entityId],
          refused: request("EN"),
          refusal: {
            code: 400,
            response: { message: "Source and target language must differ" },
          },
          retry: request("cs"),
          createdResponse: {
            idKey: "entityId",
            expected: (entityId) => ({
              entityId,
              fileName,
              rowCount: lines.length,
              warnings: [],
            }),
            readStoredFieldId,
          },
          created: (entityId) => [
            {
              entityId,
              storedName: fileName,
              cells: lines.map((line) => [line, line]),
            },
          ],
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
