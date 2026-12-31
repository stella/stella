import { Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import {
  createDocx,
  createEmptyDocument,
  createStellaStyleDocumentPreset,
} from "@stll/folio-core";
import { createBilingualDocx } from "@stll/folio-core/server";

import prepareBilingualTranslation from "@/api/handlers/bilingual-translations/prepare";
import * as analyticsCapture from "@/api/lib/analytics/capture";
import {
  DOCUMENT_PARSER_LIMIT_CODE,
  DOCUMENT_PARSER_LIMIT_MESSAGE,
  DocumentParserLimitError,
} from "@/api/lib/file-scan/docx-parser-errors";
import { getDocxLightWorkerHost } from "@/api/lib/file-scan/docx-parser-host";
import { createFileKey } from "@/api/lib/files/utils";
import { WorkRefusal } from "@/api/lib/load/work-admission";
import {
  memberSafeDb,
  memberScopedDb,
} from "@/api/tests/helpers/application-role-db";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

const BUCKET = process.env["S3_BUCKET"] ?? "stella";

let fixture: Awaited<ReturnType<typeof getRlsFixture>>;
let fakeS3: FakeS3;

// timeout: the first suite initializes the shared PGlite schema
beforeAll(async () => {
  fixture = await getRlsFixture();
  fakeS3 = startFakeS3();
  const source = createEmptyDocument({
    preset: createStellaStyleDocumentPreset(),
  });
  source.package.document.content = [
    {
      type: "paragraph",
      content: [
        {
          type: "run",
          content: [{ type: "text", text: "The parties agree." }],
        },
      ],
    },
  ];
  const { buffer } = await createBilingualDocx(await createDocx(source), {
    targetStyleSuffix: "cs",
  });
  const { ids } = fixture;
  fakeS3.put(
    BUCKET,
    createFileKey({
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      fileId: ids.fileObjectA1,
      mimeType: DOCX_MIME_TYPE,
    }),
    new Uint8Array(buffer),
    DOCX_MIME_TYPE,
  );
}, 120_000);

afterAll(async () => {
  fakeS3.stop();
  await releaseRlsFixture();
});

const makePrepareContext = () => {
  const { testDb, ids } = fixture;
  const { orgA: organizationId, wsA1: workspaceId, userA1: userId } = ids;
  const scope = { organizationId, workspaceIds: [workspaceId], userId };
  return createTestHandlerContext<
    Parameters<typeof prepareBilingualTranslation.handler>[0]
  >({
    workspaceId,
    params: { workspaceId },
    body: {
      entityId: ids.entityA1,
      fieldId: ids.fileFieldA1,
      sourceLang: "en",
      targetLang: "cs",
    },
    user: { id: userId },
    session: { activeOrganizationId: organizationId },
    safeDb: memberSafeDb(testDb, scope),
    scopedDb: memberScopedDb(testDb, scope),
    audit: () => undefined,
  });
};

describe("bilingual-translations/prepare real handler refusals", () => {
  afterEach(() => {
    mock.restore();
  });

  test("returns 503 service_busy with Retry-After and does not captureError when DOCX worker is busy", async () => {
    const captureSpy = spyOn(
      analyticsCapture,
      "captureError",
    ).mockImplementation(() => undefined);
    spyOn(getDocxLightWorkerHost(), "execute").mockResolvedValue(
      Result.err(
        new WorkRefusal({
          message: "Work capacity is unavailable",
          reason: "busy",
          retryAfterMs: 3000,
          pool: "docx-light",
        }),
      ),
    );

    const ctx = makePrepareContext();
    const answer: unknown = await prepareBilingualTranslation.handler(ctx);

    expect(answer).toMatchObject({
      code: 503,
      response: {
        code: "service_busy",
        retryable: true,
        message:
          "Documents are taking longer than usual. Try again in a moment.",
      },
    });
    expect(Number(ctx.set.headers["Retry-After"])).toBeGreaterThanOrEqual(3);
    expect(captureSpy).not.toHaveBeenCalled();
  });

  test("returns 422 document_processing_limit_exceeded and does not captureError when DOCX exceeds parser limit", async () => {
    const captureSpy = spyOn(
      analyticsCapture,
      "captureError",
    ).mockImplementation(() => undefined);
    spyOn(getDocxLightWorkerHost(), "execute").mockResolvedValue(
      Result.err(
        new DocumentParserLimitError({
          message: DOCUMENT_PARSER_LIMIT_MESSAGE,
          reason: "memory",
          op: "readBilingualDocx",
        }),
      ),
    );

    const ctx = makePrepareContext();
    const answer: unknown = await prepareBilingualTranslation.handler(ctx);

    expect(answer).toMatchObject({
      code: 422,
      response: {
        code: DOCUMENT_PARSER_LIMIT_CODE,
        retryable: false,
        message: DOCUMENT_PARSER_LIMIT_MESSAGE,
      },
    });
    expect(captureSpy).not.toHaveBeenCalled();
  });
});
