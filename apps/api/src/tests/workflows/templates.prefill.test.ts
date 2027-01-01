import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { extractedContent, templates } from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import prefill from "@/api/handlers/templates/prefill";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import { encryptContent } from "@/api/lib/content-encryption";
import { buildTemplateS3Key } from "@/api/lib/templates/storage-keys";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import {
  createTestHandlerContext,
  NO_AUDIT,
} from "@/api/tests/helpers/handler-context";
import {
  MARKED_DOCX_TEXT,
  WITHOUT_RECORDED_SOURCE,
} from "@/api/tests/helpers/marked-docx-text";
import { rlsActors } from "@/api/tests/helpers/rls-actors";
import { withTemplateModel } from "@/api/tests/helpers/template-model";
import { letterheadTemplate } from "@/api/tests/helpers/template-stories";
import { testWriteWorkflow } from "@/api/tests/helpers/write-workflow";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

describe("documents picked from a matter", () => {
  let fixture: Awaited<ReturnType<typeof getRlsFixture>>;
  // timeout: the first suite initializes the shared PGlite schema
  beforeAll(async () => {
    fixture = await getRlsFixture();
  }, 120_000);
  afterAll(releaseRlsFixture);

  test("prefill reads marked Word text in its accepted wording", async () => {
    const { ids, request, testDb } = await rlsActors(fixture);
    const templateId = createSafeId<"template">();
    const s3Key = buildTemplateS3Key(ids.orgA, templateId);
    await testDb.insert(templates).values({
      id: templateId,
      organizationId: ids.orgA,
      createdBy: ids.userA1,
      name: "Agreement",
      fileName: "agreement.docx",
      s3Key,
      scanState: "scanned",
      sizeBytes: 1,
    });
    await testDb
      .update(extractedContent)
      .set({
        ...(await encryptContent(ids.orgA, MARKED_DOCX_TEXT.stored)),
        ...WITHOUT_RECORDED_SOURCE,
        extractedAt: new Date("2099-01-01T00:00:00Z"),
      })
      .where(eq(extractedContent.entityId, ids.entityA1));
    const store = startFakeS3();
    try {
      store.put(
        envBase.S3_BUCKET,
        s3Key,
        await letterheadTemplate('{{ firm | hint("Registered name") }}'),
        DOCX_MIME_TYPE,
      );
      await withTemplateModel({ fields: [] }, async (prompts) => {
        await prefill.handler(
          request(prefill, {
            by: "owner",
            method: "POST",
            route: "/v1/templates/:templateId/prefill",
            params: { templateId },
            body: { entityIds: JSON.stringify([ids.entityA1]) },
          }),
        );

        expect(prompts).toHaveLength(1);
        expect(prompts.at(0)).toContain(MARKED_DOCX_TEXT.accepted);
        expect(prompts.at(0)).not.toContain("review-");
        expect(prompts.at(0)).not.toContain("gross-up");
      });
    } finally {
      store.stop();
    }
  });
});

testWriteWorkflow(
  prefill,
  "prefill sends only the stored header's active field after a missing source is refused",
  async (verify) => {
    const organizationId = toSafeId<"organization">("org_test");
    const templateId = createSafeId<"template">();
    const s3Key = `${organizationId}/templates/${templateId}.docx`;
    const bytes = await letterheadTemplate(
      '{{ abstract | ai("Draft the abstract") }} {{ firm | hint("Registered name") }}',
    );
    const db = createScopedDbMock({
      query: {
        templates: {
          findFirst: async () => ({
            s3Key,
            scanState: "scanned",
            fileName: "firm.docx",
          }),
        },
      },
    });
    const request = (text: string) =>
      createTestHandlerContext<Parameters<typeof prefill.handler>[0]>({
        ...db,
        audit: NO_AUDIT,
        session: { activeOrganizationId: organizationId },
        params: { templateId },
        body: { text },
      });
    const value = "Linden Quay Legal";
    const store = startFakeS3();
    const fields = [{ id: "f1", value, sourceSnippet: value }];
    try {
      store.put(envBase.S3_BUCKET, s3Key, bytes, DOCX_MIME_TYPE);
      await withTemplateModel({ fields }, async (prompts) => {
        await verify({
          read: async () =>
            prompts.map((prompt) => ({
              firm: prompt.includes(
                'f1: firm (text) — hint: \\"Registered name\\"',
              ),
              source: prompt.includes(value),
              drafted: prompt.includes("abstract"),
              obsolete: prompt.includes("obsolete"),
            })),
          before: [],
          refused: request(""),
          refusal: {
            code: 400,
            response: {
              code: "validation_error",
              message:
                "Provide at least one source: text, a file, or documents.",
            },
          },
          retry: request(value),
          success: {
            fields: [{ path: "firm", value, sourceSnippet: value }],
            ranOn: { target: "cloud" },
          },
          after: [
            { firm: true, source: true, drafted: false, obsolete: false },
          ],
        });
      });
    } finally {
      store.stop();
    }
  },
);
