import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { extractedContent, templates } from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import prefill from "@/api/handlers/templates/prefill";
import { createSafeId } from "@/api/lib/branded-types";
import { encryptContent } from "@/api/lib/content-encryption";
import { buildTemplateS3Key } from "@/api/lib/templates/storage-keys";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import {
  MARKED_DOCX_TEXT,
  WITHOUT_RECORDED_SOURCE,
} from "@/api/tests/helpers/marked-docx-text";
import { rlsActors } from "@/api/tests/helpers/rls-actors";
import { withTemplateModel } from "@/api/tests/helpers/template-model";
import { letterheadTemplate } from "@/api/tests/helpers/template-stories";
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
