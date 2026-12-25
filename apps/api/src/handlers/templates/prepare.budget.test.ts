import { panic, Result } from "better-result";
import { afterEach, expect, mock, spyOn, test } from "bun:test";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { ZipArchive } from "@stll/docx-core/zip";

import { createPrepareTemplate } from "@/api/handlers/templates/prepare";
import * as prepareTemplate from "@/api/handlers/templates/prepare-template";
import { toSafeId } from "@/api/lib/branded-types";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { testModelAdmission } from "@/api/tests/helpers/model-dispatch-admission";

const CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`;
const RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`;
const DOCUMENT = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Granted by Acme Ltd.</w:t></w:r></w:p><w:sectPr/></w:body></w:document>`;

afterEach(() => {
  mock.restore();
});

test("asks no model once the request has ended while the document was read", async () => {
  const caller = new AbortController();
  const prepareFromDocument = prepareTemplate.prepareTemplateFromDocument;
  const reading = spyOn(
    prepareTemplate,
    "prepareTemplateFromDocument",
  ).mockImplementation(async (options) => {
    caller.abort();
    return await prepareFromDocument(options);
  });
  const zip = new ZipArchive();
  zip.set("[Content_Types].xml", CONTENT_TYPES);
  zip.set("_rels/.rels", RELS);
  zip.set("word/document.xml", DOCUMENT);
  const bytes = await zip.generate({ compression: "store" });
  let asked = 0;
  const prepare = createPrepareTemplate(() => {
    asked += 1;
    return panic("No model is asked");
  });

  const prepared = await prepare.handler(
    createTestHandlerContext<Parameters<typeof prepare.handler>[0]>({
      audit: NO_AUDIT,
      body: {
        file: new File([bytes.slice()], "power.docx", {
          type: DOCX_MIME_TYPE,
        }),
      },
      modelAdmission: testModelAdmission(toSafeId<"organization">("org_1")),
      request: new Request("https://example.test/v1/templates/prepare", {
        method: "POST",
        signal: caller.signal,
      }),
      safeDb: NO_DB,
      scopedDb: NO_DB,
    }),
  );

  expect(asked).toBe(0);
  expect(reading).toHaveBeenCalledTimes(1);
  expect(Result.isOk(prepared) && prepared.value).toMatchObject({
    fieldCount: 0,
    unappliedCount: 0,
  });
});
