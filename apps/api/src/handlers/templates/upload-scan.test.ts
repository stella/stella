import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { API_FILE_SECURITY_REJECTED_ERROR_CODE } from "@stll/api-contract";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { ZipArchive } from "@stll/docx-core/zip";

import createTemplate from "@/api/handlers/templates/create";
import { discoverHandler } from "@/api/handlers/templates/discover";
import saveTemplateDocument from "@/api/handlers/templates/document/update";
import { fillHandler } from "@/api/handlers/templates/fill";
import prepareTemplate from "@/api/handlers/templates/prepare";
import { toSafeId } from "@/api/lib/branded-types";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { testRequestBudget } from "@/api/tests/helpers/request-budget";
import { asTestRaw, readTestJson } from "@/api/tests/helpers/test-tool-set";
import {
  createScopedDbMock,
  createSelectQueryMock,
} from "@/api/tests/scoped-db-mock";

// Every route that takes a template DOCX from the caller scans it before
// anything parses or stores it. The context's database handles panic when
// touched, so a 422 here also proves nothing was read or written first.

const W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";

const makeAttachedTemplateDocx = async (): Promise<File> => {
  const zip = new ZipArchive();
  zip.set(
    "word/document.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<w:document xmlns:w="${W_NS}"><w:body>` +
      `<w:p><w:r><w:t>{{name}}</w:t></w:r></w:p></w:body></w:document>`,
  );
  zip.set(
    "word/_rels/document.xml.rels",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" ' +
      'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/attachedTemplate" ' +
      'Target="https://templates.example/remote.dotm" TargetMode="External"/>' +
      "</Relationships>",
  );
  const bytes = await zip.generate({ compression: "store" });
  return new File([bytes], "linked.docx", { type: DOCX_MIME_TYPE });
};

type RejectionBody = {
  code?: string | undefined;
  issues?: unknown[] | undefined;
};

const expectSecurityRejection = (body: RejectionBody): void => {
  expect(body.code).toBe(API_FILE_SECURITY_REJECTED_ERROR_CODE);
  expect(
    body.issues?.map((issue) =>
      typeof issue === "object" && issue !== null && "code" in issue
        ? issue.code
        : undefined,
    ),
  ).toContain("ooxml_attached_template");
};

const expectHandlerRejection = (result: unknown): void => {
  if (
    typeof result !== "object" ||
    result === null ||
    !("code" in result) ||
    !("response" in result)
  ) {
    throw new Error("expected a status response");
  }
  expect(result.code).toBe(422);
  expectSecurityRejection(asTestRaw<RejectionBody>(result.response));
};

describe("template uploads are scanned", () => {
  test("create refuses a DOCX the scan rejects", async () => {
    // Only the sender's membership is read before the file.
    const membership = createScopedDbMock({
      select: () => createSelectQueryMock([{ id: "member" }]),
    });
    const result = await createTemplate.handler(
      createTestHandlerContext<Parameters<typeof createTemplate.handler>[0]>({
        audit: NO_AUDIT,
        safeDb: NO_DB,
        scopedDb: membership.scopedDb,
        body: { file: await makeAttachedTemplateDocx(), name: "Linked" },
      }),
    );

    expectHandlerRejection(result);
    expect(membership.getCallCount()).toBe(1);
  });

  test("saving a template document refuses a DOCX the scan rejects", async () => {
    const result = await saveTemplateDocument.handler(
      createTestHandlerContext<
        Parameters<typeof saveTemplateDocument.handler>[0]
      >({
        audit: NO_AUDIT,
        safeDb: NO_DB,
        scopedDb: NO_DB,
        body: {
          file: await makeAttachedTemplateDocx(),
          expectedUpdatedAt: new Date(0).toISOString(),
        },
        params: {
          templateId: toSafeId<"template">(
            "00000000-0000-4000-8000-000000000001",
          ),
        },
      }),
    );

    expectHandlerRejection(result);
  });

  test("prepare refuses a DOCX the scan rejects", async () => {
    const result = await prepareTemplate.handler(
      createTestHandlerContext<Parameters<typeof prepareTemplate.handler>[0]>({
        audit: NO_AUDIT,
        safeDb: NO_DB,
        scopedDb: NO_DB,
        body: { file: await makeAttachedTemplateDocx() },
      }),
    );

    expectHandlerRejection(result);
  });

  test("discover refuses a DOCX the scan rejects", async () => {
    const response = await discoverHandler({
      organizationId: toSafeId<"organization">("org_test"),
      body: { file: await makeAttachedTemplateDocx() },
    });

    expect(Result.isError(response)).toBe(true);
    if (Result.isError(response)) {
      expect(response.error.status).toBe(422);
      expectSecurityRejection(response.error);
    }
  });

  test("fill refuses a DOCX the scan rejects", async () => {
    const context = createTestHandlerContext({
      audit: NO_AUDIT,
      safeDb: NO_DB,
      scopedDb: NO_DB,
    });
    const response = await fillHandler({
      templateSkills: { type: "member" },
      budget: testRequestBudget(),
      safeDb: context.safeDb,
      scopedDb: context.scopedDb,
      organizationId: context.session.activeOrganizationId,
      userId: context.user.id,
      query: {},
      body: { file: await makeAttachedTemplateDocx(), values: "{}" },
    });

    if (!(response instanceof Response)) {
      panic("Expected a fill rejection");
    }
    expect(response.status).toBe(422);
    expectSecurityRejection(await readTestJson<RejectionBody>(response));
  });
});
