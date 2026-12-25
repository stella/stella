import { type InferOk, Result } from "better-result";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import type { Paragraph } from "@stll/docx-core/model";
import {
  createDocx,
  createEmptyDocument,
  createStellaStyleDocumentPreset,
} from "@stll/folio-core";
import { readBilingualDocx } from "@stll/folio-core/server";

import { entities, fields } from "@/api/db/schema";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { toSafeId } from "@/api/lib/branded-types";
import type {
  createEntityFromBuffer,
  CreateEntityFromBufferResult,
} from "@/api/lib/entities/create-from-buffer";
import { validateDocxBuffer } from "@/api/lib/entity-versions/validate-docx-buffer";
import { REQUEST_WORK_LIMIT_MS } from "@/api/lib/load/request-time-limits";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import { installRecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";
import type { RecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";
import { testScannedFile } from "@/api/tests/helpers/scanned-file";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

beforeEach(() => {
  createEntityFromBufferMock.mockClear();
  loadEntityVersionDocxBufferMock.mockClear();
  scanFileMock.mockClear();
});

const organizationId = toSafeId<"organization">(
  "00000000-0000-0000-0000-000000000001",
);
const workspaceId = toSafeId<"workspace">(
  "00000000-0000-0000-0000-000000000002",
);
const entityId = toSafeId<"entity">("00000000-0000-0000-0000-000000000003");
const fieldId = toSafeId<"field">("00000000-0000-0000-0000-000000000004");
const userId = toSafeId<"user">("00000000-0000-0000-0000-000000000005");
const entityVersionId = toSafeId<"entityVersion">(
  "00000000-0000-0000-0000-000000000006",
);
const propertyId = toSafeId<"property">("00000000-0000-0000-0000-000000000007");

const clause = (text: string, styleId: string): Paragraph => ({
  type: "paragraph",
  formatting: { styleId },
  content: [{ type: "run", formatting: {}, content: [{ type: "text", text }] }],
});

const buildSourceDocx = async (): Promise<ArrayBuffer> => {
  const doc = createEmptyDocument({
    preset: createStellaStyleDocumentPreset(),
  });
  doc.package.document.content = [
    clause("Definitions", "ClauseHeading1"),
    clause("Agreement means this contract.", "ClauseParagraph1"),
    clause("Term", "ClauseHeading1"),
    {
      type: "table",
      rows: [
        {
          type: "tableRow",
          cells: [{ type: "tableCell", content: [clause("Name:", "Normal")] }],
        },
      ],
    },
  ];
  return createDocx(doc);
};

const sourceDocx = await buildSourceDocx();

const loadSource = async () =>
  Result.ok({
    entityId,
    workspaceId,
    entityVersionId,
    fileId: toSafeId<"userFile">("00000000-0000-0000-0000-000000000008"),
    buffer: sourceDocx,
    scanned: testScannedFile({ bytes: sourceDocx, mimeType: DOCX_MIME_TYPE }),
    fileName: "Smlouva.docx",
    mimeType: DOCX_MIME_TYPE,
    sizeBytes: sourceDocx.byteLength,
    filePropertyId: propertyId,
  });
const loadEntityVersionDocxBufferMock = mock(loadSource);

type ScanFileInput = {
  buffer: Uint8Array;
  declaredMimeType: string;
  fileName: string;
};
type ScanVerdict = "accept" | "reject";
let scanVerdict: ScanVerdict = "accept";
const scanFileMock = mock(async (_input: ScanFileInput) =>
  Result.ok(
    scanVerdict === "accept"
      ? { verdict: "accept" as const, findings: [] }
      : {
          verdict: "reject" as const,
          findings: [
            {
              rule: "mime-magic-mismatch",
              severity: "reject" as const,
              message: "content does not match",
            },
          ],
        },
  ),
);

type CreateEntityFromBufferInput = Parameters<typeof createEntityFromBuffer>[0];
const createEntityFromBufferMock = mock(
  async ({ fileName }: CreateEntityFromBufferInput) =>
    Result.ok({
      entityId: toSafeId<"entity">("00000000-0000-0000-0000-000000000099"),
      entityVersionId: toSafeId<"entityVersion">(
        "00000000-0000-0000-0000-000000000097",
      ),
      fieldId: toSafeId<"field">("00000000-0000-0000-0000-000000000098"),
      fileName,
      renamed: false,
    } satisfies InferOk<CreateEntityFromBufferResult>),
);

const { createBilingualEntityHandler } = await import("./create");
const createBilingualEntity = createBilingualEntityHandler({
  createEntityFromBuffer: createEntityFromBufferMock,
  getScanWarnings: () => null,
  loadEntityVersionDocxBuffer: loadEntityVersionDocxBufferMock,
  scanFile: asTestRaw(scanFileMock),
});

type Ctx = Parameters<typeof createBilingualEntity.handler>[0];

const createContext = (body: Partial<Ctx["body"]> = {}): Ctx =>
  asTestRaw<Ctx>({
    body: {
      entityId,
      fieldId,
      sourceLang: "cs",
      targetLang: "en",
      ...body,
    },
    ...createScopedDbMock({
      select: () => ({
        from: (table: unknown) => ({
          where: () => ({
            limit: async () => {
              if (table === entities) {
                return [{ id: entityId }];
              }
              if (table === fields) {
                return [{ id: fieldId }];
              }
              return [];
            },
          }),
        }),
      }),
    }),
    session: { activeOrganizationId: organizationId },
    workspaceId,
    user: { id: userId },
    recordAuditEvent: async () => {},
    memberRole: sessionMemberRole("owner"),
    getActiveWorkspaceIds: async () => [workspaceId],
    getAccessibleWorkspaces: async () => [],
    getWorkspaceAccess: async () => null,
    getOrgAISettings: createTestOrgAISettingsGetter({
      promptCachingEnabled: true,
    }),
    request: new Request("http://localhost/entities/test/bilingual"),
    route: "/v1/entities/:workspaceId/bilingual" satisfies ApiRoutePath,
  });

describe("createBilingualEntity", () => {
  let analytics: RecordingAnalytics;

  beforeEach(() => {
    analytics = installRecordingAnalytics();
    scanVerdict = "accept";
    loadEntityVersionDocxBufferMock.mockClear();
    scanFileMock.mockClear();
    createEntityFromBufferMock.mockClear();
  });

  afterEach(() => {
    analytics.restore();
  });

  test("rejects identical source and target languages before loading anything", async () => {
    const result = await createBilingualEntity.handler(
      createContext({ sourceLang: "en", targetLang: "EN" }),
    );

    expect(result).toEqual({
      code: 400,
      response: { message: "Source and target language must differ" },
    });
    expect(loadEntityVersionDocxBufferMock).not.toHaveBeenCalled();
  });

  test("saves a valid two-column DOCX named after both languages", async () => {
    const result = await createBilingualEntity.handler(createContext());

    expect(result).toMatchObject({
      fileName: "Smlouva (CS-EN).docx",
      rowCount: 4,
      warnings: [],
    });
    expect(createEntityFromBufferMock).toHaveBeenCalledTimes(1);
    const written = createEntityFromBufferMock.mock.calls.at(0)?.[0];
    if (!written) {
      throw new Error("createEntityFromBuffer was not called");
    }
    expect(written.mimeType).toBe(DOCX_MIME_TYPE);
    expect(written.fileName).toBe("Smlouva (CS-EN).docx");
    expect(await validateDocxBuffer(written.buffer)).toEqual({ valid: true });
    const tableRow = (await readBilingualDocx(written.buffer)).find(
      (row) => row.kind === "table",
    );
    expect(tableRow).toMatchObject({ kind: "table", layout: "stacked" });
    expect(scanFileMock.mock.calls.at(0)?.[0]).toMatchObject({
      declaredMimeType: DOCX_MIME_TYPE,
      fileName: "Smlouva (CS-EN).docx",
    });
    // Layout, DOCX validation, and the scan all succeeded, so nothing was
    // reported: this pins that the happy path is silent.
    expect(analytics.exceptions()).toEqual([]);
  });

  test("stores nothing once the source took all of the time", async () => {
    const startedAt = 1000;
    const clock = spyOn(performance, "now").mockReturnValue(startedAt);
    const slowSource = createBilingualEntityHandler({
      createEntityFromBuffer: createEntityFromBufferMock,
      getScanWarnings: () => null,
      loadEntityVersionDocxBuffer: async () => {
        clock.mockReturnValue(startedAt + REQUEST_WORK_LIMIT_MS);
        return await loadSource();
      },
      scanFile: asTestRaw(scanFileMock),
    });
    try {
      expect(await slowSource.handler(createContext())).toMatchObject({
        code: 503,
        response: { code: "service_unavailable" },
      });
    } finally {
      clock.mockRestore();
    }
    expect(scanFileMock).not.toHaveBeenCalled();
    expect(createEntityFromBufferMock).not.toHaveBeenCalled();
  });

  test("does not persist a document the security scan rejects", async () => {
    scanVerdict = "reject";
    const result = await createBilingualEntity.handler(createContext());

    expect(result).toEqual({
      code: 422,
      response: {
        message: "Bilingual document rejected: content does not match",
      },
    });
    expect(createEntityFromBufferMock).not.toHaveBeenCalled();
    // A scan verdict is an expected outcome the caller is told about; only a
    // scanner that fails to run is reported.
    expect(analytics.exceptions()).toEqual([]);
  });
});
