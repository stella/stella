import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { DOCX_MIME_TYPE, PDF_MIME_TYPE } from "@stll/api-contract/mime-types";

import { compareDocxBuffers } from "@/api/handlers/documents/compare";
import type {
  DocumentCompareProps,
  DocumentCompareResponse,
  DocumentComparison,
} from "@/api/handlers/documents/compare";
import { toSafeId } from "@/api/lib/branded-types";
import { extractFileDeliveryText } from "@/api/lib/file-delivery/text";
import { sanitizeFilenamePreservingExtension } from "@/api/lib/sanitize-filename";
import {
  COMPARE_DOCUMENTS_DOWNLOAD_TOOL_DEFINITION,
  COMPARE_DOCUMENTS_TOOL_DEFINITION,
  handleCompareDocumentsDownloadTool,
  handleCompareDocumentsTool,
} from "@/api/mcp/document-compare-tool";
import type { CompareDocumentsDependencies } from "@/api/mcp/document-compare-tool";
import type {
  FileComparisonRunOptions,
  FileComparisonRunOutcome,
} from "@/api/mcp/file-comparison-run";
import { handleReadFileDeliveryText } from "@/api/mcp/file-delivery-text-tool";
import { boundaryInputSchema } from "@/api/mcp/opaque-cursor-markers";
import { notFoundResult, wordToolResponse } from "@/api/mcp/tool-utils";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { docxWithKeptChanges } from "@/api/tests/helpers/docx-with-kept-changes";
import { minimalDocx } from "@/api/tests/helpers/minimal-docx";
import { testDocxFile } from "@/api/tests/helpers/scanned-file";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

const WORKSPACE_ID = "11111111-1111-4111-8111-111111111111";
const DOCUMENT_ID = "22222222-2222-4222-8222-222222222222";
const BASE_VERSION_ID = "33333333-3333-4333-8333-333333333333";
const TARGET_VERSION_ID = "44444444-4444-4444-8444-444444444444";
const AGREEMENT_PROPERTY_ID = "55555555-5555-4555-8555-555555555555";
const EXHIBIT_PROPERTY_ID = "66666666-6666-4666-8666-666666666666";
const BASE_UPLOAD_ID = "77777777-7777-4777-8777-777777777777";
const TARGET_UPLOAD_ID = "88888888-8888-4888-8888-888888888888";

type FieldRow = {
  versionId: string;
  propertyId: string;
  propertyName: string;
  content: { type: string; mimeType?: string; encrypted?: boolean };
};

const docxField = (versionId: string, propertyId: string, name: string) => ({
  versionId,
  propertyId,
  propertyName: name,
  content: { type: "file", mimeType: DOCX_MIME_TYPE, encrypted: false },
});

const createHarness = ({
  accessible = true,
  grantedScopes = ["stella:documents_write"],
  fieldRows = [
    docxField(BASE_VERSION_ID, AGREEMENT_PROPERTY_ID, "Agreement"),
    docxField(TARGET_VERSION_ID, AGREEMENT_PROPERTY_ID, "Agreement"),
  ],
  response = { results: [] } satisfies DocumentCompareResponse,
  uploadsOutcome,
}: {
  accessible?: boolean;
  grantedScopes?: string[];
  fieldRows?: FieldRow[];
  response?: DocumentCompareResponse;
  uploadsOutcome?: FileComparisonRunOutcome;
} = {}) => {
  const comparedWith: DocumentCompareProps[] = [];
  const ranUploads: FileComparisonRunOptions[] = [];

  const builder = {
    select: () => builder,
    from: () => builder,
    innerJoin: () => builder,
    where: () => builder,
    limit: async () => await Promise.resolve(fieldRows),
  };
  const { safeDb, scopedDb } = createScopedDbMock({
    query: {
      entities: {
        findFirst: async () =>
          await Promise.resolve({
            workspaceId: toSafeId<"workspace">(WORKSPACE_ID),
            kind: "document",
            name: "Agreement",
          }),
      },
    },
    select: builder.select,
  });

  const context = asTestRaw<AuthorizedMcpRequestContext>({
    accessibleWorkspaceIds: accessible
      ? [toSafeId<"workspace">(WORKSPACE_ID)]
      : [],
    accessibleWorkspaceIdSet: new Set([WORKSPACE_ID]),
    accessibleWorkspaceStatusById: new Map([[WORKSPACE_ID, "active"]]),
    accessibleWorkspaces: [
      { id: toSafeId<"workspace">(WORKSPACE_ID), status: "active" },
    ],
    grantedScopes,
    memberRole: "owner",
    organizationId: toSafeId<"organization">("org_1"),
    recordAuditEvent: async () => {
      await Promise.resolve();
    },
    safeDb,
    scopedDb,
    userId: toSafeId<"user">("user_1"),
    userEmail: "standard@example.test",
  });

  const compare: CompareDocumentsDependencies["compare"] = (props) =>
    (async function* () {
      comparedWith.push(props);
      // The real generator reads the document before comparing; the fake only
      // records what it was asked to compare.
      yield* Result.await(Promise.resolve(Result.ok(undefined)));
      return Result.ok(response);
    })();

  const runFileComparison: CompareDocumentsDependencies["runFileComparison"] =
    async (options) => {
      ranUploads.push(options);
      return await Promise.resolve(
        uploadsOutcome ?? {
          status: "error",
          response: notFoundResult("no staged uploads", "stage them first"),
        },
      );
    };

  return {
    comparedWith,
    context,
    ranUploads,
    download: async (args: Record<string, unknown>) =>
      wordToolResponse(
        await handleCompareDocumentsDownloadTool(
          { args, context },
          { compare, runFileComparison },
        ),
        boundaryInputSchema(COMPARE_DOCUMENTS_DOWNLOAD_TOOL_DEFINITION),
      ),
    run: async (args: Record<string, unknown>) =>
      wordToolResponse(
        await handleCompareDocumentsTool(
          { args, context },
          { compare, runFileComparison },
        ),
        boundaryInputSchema(COMPARE_DOCUMENTS_TOOL_DEFINITION),
      ),
  };
};

const versionsArgs = (overrides: Record<string, unknown> = {}) => ({
  source: {
    type: "versions",
    document_id: DOCUMENT_ID,
    base_version_id: BASE_VERSION_ID,
    target_version_ids: [TARGET_VERSION_ID],
  },
  base_tracked_changes: "accept",
  target_tracked_changes: "accept",
  ...overrides,
});

type CompareHarness = ReturnType<typeof createHarness>;
type CompareToolResult = Awaited<
  ReturnType<CompareHarness["download" | "run"]>
>;

const errorOf = (result: CompareToolResult) => {
  if (
    "egress" in result ||
    result.status !== "error" ||
    result.error.type !== "structured"
  ) {
    throw new Error(
      `Expected a structured error, got ${JSON.stringify(result)}`,
    );
  }
  return result.error;
};

const dataOf = (result: CompareToolResult) => {
  if (result.status !== "success") {
    throw new Error(`Expected success, got ${JSON.stringify(result)}`);
  }
  return result.data;
};

describe("compare_documents", () => {
  test("compares the requested base against every target of a versions source", async () => {
    const harness = createHarness();

    const result = await harness.run(versionsArgs());

    expect(dataOf(result)).toEqual({ results: [] });
    expect(COMPARE_DOCUMENTS_TOOL_DEFINITION).toMatchObject({
      access: "write",
      scope: "stella:documents_write",
      annotations: { destructiveHint: false, readOnlyHint: false },
      permissions: { type: "all", permissions: { entity: ["update"] } },
    });
    expect(harness.comparedWith).toHaveLength(1);
    expect(harness.comparedWith.at(0)?.body).toMatchObject({
      filePropertyId: AGREEMENT_PROPERTY_ID,
      selection: {
        type: "versions",
        baseVersionId: BASE_VERSION_ID,
        targetVersionIds: [TARGET_VERSION_ID],
      },
      baseTrackedChanges: "accept",
      targetTrackedChanges: "accept",
      mode: "strict",
      granularity: "word",
      output: { type: "download" },
    });
    expect(harness.comparedWith.at(0)?.params).toEqual({
      workspaceId: toSafeId<"workspace">(WORKSPACE_ID),
      documentId: toSafeId<"entity">(DOCUMENT_ID),
    });
  });

  test("keeps the canonical read tool separate from legacy version writes", async () => {
    const harness = createHarness({ grantedScopes: ["stella:read"] });
    expect(COMPARE_DOCUMENTS_DOWNLOAD_TOOL_DEFINITION).toMatchObject({
      access: "read",
      scope: "stella:read",
      annotations: { readOnlyHint: true },
      permissions: { type: "all", permissions: { workspace: ["read"] } },
    });
    const withVersion = versionsArgs({ output_mode: "version" });
    expect(errorOf(await harness.download(withVersion)).code).toBe(
      "validation_error",
    );
    expect(errorOf(await harness.run(withVersion)).code).toBe(
      "permission_denied",
    );
    expect(harness.comparedWith).toHaveLength(0);
    expect(dataOf(await harness.download(versionsArgs()))).toEqual({
      results: [],
    });
    expect(harness.comparedWith.at(0)?.body.output).toEqual({
      type: "download",
    });
  });

  test("passes the text choice to the stored-version comparison", async () => {
    const harness = createHarness();
    await harness.download(versionsArgs({ include_text: true }));
    expect(harness.comparedWith.at(0)?.body.includeText).toBe(true);
  });

  test("returns the released created result for an authorized legacy version save", async () => {
    const harness = createHarness({
      response: asTestRaw<DocumentCompareResponse>({
        results: [
          {
            status: "created",
            baseVersionId: BASE_VERSION_ID,
            targetVersionId: TARGET_VERSION_ID,
            redlineVersionId: "99999999-9999-4999-8999-999999999999",
            file: {
              fileName: "Redline.docx",
              versionNumber: 3,
              openUrl: "https://stll.app/matter",
              download: {
                status: "available",
                fileName: "Redline.docx",
                contentType: DOCX_MIME_TYPE,
                sha256: "a".repeat(64),
                sizeBytes: 123,
                downloadUrl: "https://s3.example/redline",
                expiresAt: "2026-09-20T12:00:00.000Z",
              },
            },
            changes: [],
            verification: { status: "verified" },
            unsupported: [],
            compatibility: { status: "standard-ooxml" },
            unresolvedTrackedChanges: { base: 0, target: 0 },
          },
        ],
      }),
    });
    const data = dataOf(
      await harness.run(versionsArgs({ output_mode: "version" })),
    );
    expect(harness.comparedWith.at(0)?.body.output).toEqual({
      type: "version",
    });
    expect(data.results.at(0)).toMatchObject({
      status: "created",
      redlineVersionId: "99999999-9999-4999-8999-999999999999",
      fileName: "Redline.docx",
      versionNumber: 3,
      openUrl: "https://stll.app/matter",
    });
    const result = data.results.at(0);
    expect(result?.status === "created" && result.download).toMatchObject({
      status: "available",
      downloadUrl: "https://s3.example/redline",
      expiresAt: "2026-09-20T12:00:00.000Z",
    });
  });

  test("rejects a stored comparison outside the caller's accessible matters", async () => {
    const harness = createHarness({ accessible: false });

    expect(errorOf(await harness.run(versionsArgs())).code).toBe("not_found");
    expect(harness.comparedWith).toHaveLength(0);
  });

  test("compares a previous source against the predecessor the handler picks", async () => {
    const harness = createHarness({
      fieldRows: [
        docxField(TARGET_VERSION_ID, AGREEMENT_PROPERTY_ID, "Agreement"),
      ],
    });

    const result = await harness.run({
      source: {
        type: "previous",
        document_id: DOCUMENT_ID,
        target_version_id: TARGET_VERSION_ID,
      },
      base_tracked_changes: "keep",
      target_tracked_changes: "reject",
    });

    expect(dataOf(result)).toEqual({ results: [] });
    expect(harness.comparedWith.at(0)?.body).toMatchObject({
      selection: { type: "previous", targetVersionId: TARGET_VERSION_ID },
      baseTrackedChanges: "keep",
      targetTrackedChanges: "reject",
      output: { type: "download" },
    });
  });

  test("names the candidates instead of guessing between several DOCX properties", async () => {
    const harness = createHarness({
      fieldRows: [
        docxField(BASE_VERSION_ID, AGREEMENT_PROPERTY_ID, "Agreement"),
        docxField(TARGET_VERSION_ID, AGREEMENT_PROPERTY_ID, "Agreement"),
        docxField(BASE_VERSION_ID, EXHIBIT_PROPERTY_ID, "Exhibit"),
        docxField(TARGET_VERSION_ID, EXHIBIT_PROPERTY_ID, "Exhibit"),
      ],
    });

    const error = errorOf(await harness.run(versionsArgs()));

    expect(error.code).toBe("validation_error");
    expect(error.hint).toContain(AGREEMENT_PROPERTY_ID);
    expect(error.hint).toContain(EXHIBIT_PROPERTY_ID);
    expect(error.hint).toContain("source.file_property_id");
    expect(error.hint).toContain("Call compare_documents again");
    const readError = errorOf(await harness.download(versionsArgs()));
    expect(readError.hint).toContain("Call compare_documents_download again");
    expect(error.issues?.map(({ path }) => path)).toEqual([
      "source.file_property_id",
      "source.file_property_id",
    ]);
    // The refusal is the point: a wrong pick redlines the wrong file.
    expect(harness.comparedWith).toHaveLength(0);
  });

  test("uses an explicitly named file property without resolving one", async () => {
    const harness = createHarness({
      fieldRows: [
        docxField(BASE_VERSION_ID, AGREEMENT_PROPERTY_ID, "Agreement"),
        docxField(TARGET_VERSION_ID, AGREEMENT_PROPERTY_ID, "Agreement"),
        docxField(BASE_VERSION_ID, EXHIBIT_PROPERTY_ID, "Exhibit"),
        docxField(TARGET_VERSION_ID, EXHIBIT_PROPERTY_ID, "Exhibit"),
      ],
    });

    const result = await harness.run(
      versionsArgs({
        source: {
          type: "versions",
          document_id: DOCUMENT_ID,
          base_version_id: BASE_VERSION_ID,
          target_version_ids: [TARGET_VERSION_ID],
          file_property_id: EXHIBIT_PROPERTY_ID,
        },
      }),
    );

    expect(dataOf(result)).toEqual({ results: [] });
    expect(harness.comparedWith.at(0)?.body.filePropertyId).toBe(
      toSafeId<"property">(EXHIBIT_PROPERTY_ID),
    );
  });

  test("reports a document that stores no DOCX on the versions being compared", async () => {
    const harness = createHarness({
      fieldRows: [
        {
          versionId: BASE_VERSION_ID,
          propertyId: AGREEMENT_PROPERTY_ID,
          propertyName: "Scan",
          content: { type: "file", mimeType: PDF_MIME_TYPE, encrypted: false },
        },
      ],
    });

    const error = errorOf(await harness.run(versionsArgs()));

    expect(error.code).toBe("not_found");
    expect(error.hint).toContain("list_properties");
    expect(harness.comparedWith).toHaveLength(0);
  });

  test("rejects a malformed version id at the boundary, naming the field", async () => {
    const harness = createHarness();

    const error = errorOf(
      await harness.run(
        versionsArgs({
          source: {
            type: "versions",
            document_id: DOCUMENT_ID,
            base_version_id: "not-a-uuid",
            target_version_ids: [TARGET_VERSION_ID],
          },
        }),
      ),
    );

    expect(error.code).toBe("validation_error");
    expect(error.issues?.map(({ path }) => path)).toContain(
      "source.base_version_id",
    );
    expect(harness.comparedWith).toHaveLength(0);
  });

  test("returns a temporary link for a stored-version download, saving no version", async () => {
    const harness = createHarness({
      response: asTestRaw<DocumentCompareResponse>({
        results: [
          {
            status: "downloadable",
            baseVersionId: toSafeId<"entityVersion">(BASE_VERSION_ID),
            targetVersionId: toSafeId<"entityVersion">(TARGET_VERSION_ID),
            fileName: "Agreement v2 redline.docx",
            download: {
              downloadUrl: "https://s3.example/stored-redline",
              expiresAt: "2026-09-20T12:00:00.000Z",
              fileName: "Agreement v2 redline.docx",
              contentType: DOCX_MIME_TYPE,
              sha256: "a".repeat(64),
              sizeBytes: 123,
            },
            changes: [
              { kind: "insert" },
              { kind: "insert" },
              { kind: "delete" },
            ],
            verification: { status: "verified" },
            unsupported: [],
            compatibility: { status: "standard-ooxml" },
            unresolvedTrackedChanges: { base: 0, target: 0 },
          },
        ],
      }),
    });

    const data = dataOf(await harness.run(versionsArgs()));

    expect(harness.comparedWith.at(0)?.body.output).toEqual({
      type: "download",
    });
    expect(data).toEqual({
      results: [
        {
          status: "downloadable",
          baseVersionId: BASE_VERSION_ID,
          targetVersionId: TARGET_VERSION_ID,
          fileName: "Agreement v2 redline.docx",
          download: {
            downloadUrl: "https://s3.example/stored-redline",
            expiresAt: "2026-09-20T12:00:00.000Z",
            fileName: "Agreement v2 redline.docx",
            contentType: DOCX_MIME_TYPE,
            sha256: "a".repeat(64),
            sizeBytes: 123,
          },
          changeCount: 3,
          changeCountsByKind: { insert: 2, delete: 1 },
          verification: { status: "verified" },
          compatibility: { status: "standard-ooxml" },
          unsupported: [],
        },
      ],
    });
    // A stored-version download names versions, never upload ids.
    expect(JSON.stringify(data)).not.toContain("UploadId");
  });
});

describe("compare_documents uploads source", () => {
  const uploadsArgs = (overrides: Record<string, unknown> = {}) => ({
    source: {
      type: "uploads",
      base_upload_id: BASE_UPLOAD_ID,
      target_upload_id: TARGET_UPLOAD_ID,
    },
    base_tracked_changes: "accept",
    target_tracked_changes: "accept",
    ...overrides,
  });

  test.each([undefined, "download"] as const)(
    "returns a staged download with compatibility mode %s",
    async (outputMode) => {
      const harness = createHarness({
        uploadsOutcome: {
          status: "ok",
          result: {
            status: "upload_downloadable",
            baseUploadId: BASE_UPLOAD_ID,
            comparison: asTestRaw<DocumentComparison>({
              unresolvedTrackedChanges: { base: 0, target: 0 },
              changes: [{ kind: "insert" }, { kind: "insert" }],
              compatibility: { status: "standard-ooxml" },
              unsupported: [],
              verification: { status: "verified" },
            }),
            download: {
              downloadUrl: "https://s3.example/redline",
              expiresAt: "2026-09-20T12:00:00.000Z",
              fileName: "Revised redline.docx",
              contentType: DOCX_MIME_TYPE,
              sha256: "a".repeat(64),
              sizeBytes: 123,
            },
            scanWarnings: [],
            targetUploadId: TARGET_UPLOAD_ID,
          },
        },
      });

      const data = dataOf(
        await harness.run(
          uploadsArgs(
            outputMode === undefined ? {} : { output_mode: outputMode },
          ),
        ),
      );

      expect(harness.ranUploads.at(0)).toMatchObject({
        baseUploadId: BASE_UPLOAD_ID,
        targetUploadId: TARGET_UPLOAD_ID,
      });
      expect(data).toEqual({
        results: [
          {
            status: "upload_downloadable",
            baseUploadId: BASE_UPLOAD_ID,
            targetUploadId: TARGET_UPLOAD_ID,
            fileName: "Revised redline.docx",
            download: {
              downloadUrl: "https://s3.example/redline",
              expiresAt: "2026-09-20T12:00:00.000Z",
              fileName: "Revised redline.docx",
              contentType: DOCX_MIME_TYPE,
              sha256: "a".repeat(64),
              sizeBytes: 123,
            },
            changeCount: 2,
            changeCountsByKind: { insert: 2 },
            verification: { status: "verified" },
            compatibility: { status: "standard-ooxml" },
            unsupported: [],
          },
        ],
      });
      // The change list is the document, not a report on it.
      expect(JSON.stringify(data)).not.toContain('"changes"');
    },
  );

  test.each([
    {
      keptChanges: true,
      told: {
        base: 3,
        target: 3,
        message:
          "Tracked changes that could not be accepted or rejected are still " +
          "in the compared text: 3 in the base version, 3 in the target " +
          "version. Tell the user.",
      },
    },
    { keptChanges: false, told: undefined },
  ])(
    "names the tracked changes a comparison left in the files: $keptChanges",
    async ({ keptChanges, told }) => {
      const side = async (term: string) => ({
        file: testDocxFile(await docxWithKeptChanges({ keptChanges, term })),
        trackedChanges: "accept" as const,
      });
      const comparison = (
        await compareDocxBuffers({
          author: "Ada Lovelace",
          base: await side("30 days"),
          granularity: "word",
          mode: "strict",
          signal: new AbortController().signal,
          target: await side("60 days"),
          timestamp: "2026-09-02T09:30:00.000Z",
        })
      ).unwrap();
      const harness = createHarness({
        uploadsOutcome: {
          status: "ok",
          result: {
            status: "upload_previewed",
            baseUploadId: BASE_UPLOAD_ID,
            comparison,
            scanWarnings: [],
            targetUploadId: TARGET_UPLOAD_ID,
          },
        },
      });

      const [result] = dataOf(
        await harness.run(uploadsArgs({ output_mode: "preview" })),
      ).results;

      if (result?.status !== "upload_previewed") {
        throw new TypeError("Expected a previewed comparison");
      }
      expect(result.changeCount).toBe(1);
      expect(result.unresolvedTrackedChanges).toEqual(told);
    },
  );

  test("refuses version mode for staged uploads", async () => {
    const harness = createHarness();

    const error = errorOf(
      await harness.run(uploadsArgs({ output_mode: "version" })),
    );

    expect(error.code).toBe("validation_error");
    expect(error.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "output_mode" }),
      ]),
    );
    expect(harness.ranUploads).toHaveLength(0);
  });

  // timeout: both text pages launch an isolated DOCX parser.
  test("pages uploaded comparison text through the delivered redline", async () => {
    const first = "a".repeat(20_000);
    const rest = "Revised term.";
    const bytes = await minimalDocx(
      `<w:p><w:r><w:t>${first}${rest}</w:t></w:r></w:p>`,
    );
    const text = await extractFileDeliveryText({
      bytes,
      contentType: DOCX_MIME_TYPE,
      includeText: true,
    });
    const fileName = sanitizeFilenamePreservingExtension("redline.docx");
    const downloadUrl =
      "https://api.example.test/v1/file-content/delivery/redline";
    const readUrls: string[] = [];
    const harness = createHarness({
      uploadsOutcome: {
        status: "ok",
        result: {
          status: "upload_downloadable",
          baseUploadId: BASE_UPLOAD_ID,
          targetUploadId: TARGET_UPLOAD_ID,
          comparison: asTestRaw<DocumentComparison>({
            unresolvedTrackedChanges: { base: 0, target: 0 },
            changes: [],
            compatibility: { status: "standard-ooxml" },
            unsupported: [],
            verification: { status: "verified" },
          }),
          scanWarnings: [],
          download: {
            downloadUrl,
            expiresAt: "2099-12-02T09:10:00.000Z",
            fileName,
            contentType: DOCX_MIME_TYPE,
            sha256: "a".repeat(64),
            sizeBytes: bytes.byteLength,
            text,
          },
        },
      },
    });
    const original = dataOf(
      await harness.download(uploadsArgs({ include_text: true })),
    ).results.at(0);
    if (original?.status !== "upload_downloadable") {
      throw new Error("Expected an uploaded redline");
    }
    const page = original.download.text;
    expect(page).toEqual({
      status: "available",
      content: first,
      nextCursor: first.length,
    });
    if (page?.status !== "available" || page.nextCursor === null) {
      throw new Error("Expected a text cursor");
    }

    const readPage = async (textCursor: number) =>
      await handleReadFileDeliveryText(
        {
          args: {
            download_url: original.download.downloadUrl,
            text_cursor: textCursor,
          },
          context: harness.context,
        },
        async ({ url }) => {
          readUrls.push(url);
          return await Promise.resolve(
            Result.ok({
              bytes: Uint8Array.from(bytes).buffer,
              fileName,
              contentType: DOCX_MIME_TYPE,
            }),
          );
        },
      );
    const continuation = await readPage(page.nextCursor);
    expect(continuation).toMatchObject({
      status: "success",
      data: { text: { status: "available", content: rest, nextCursor: null } },
    });
    expect(await readPage(first.length + rest.length + 1)).toMatchObject({
      status: "success",
      data: {
        text: {
          status: "invalid_cursor",
          hint: "Pass 0 as the text cursor to start again at the beginning of the file.",
        },
      },
    });
    expect(await readPage(0)).toMatchObject({
      status: "success",
      data: { text: page },
    });
    expect(readUrls).toEqual([downloadUrl, downloadUrl, downloadUrl]);
    expect(harness.ranUploads).toHaveLength(1);
  }, 30_000);

  test("never reaches the stored-version path for a staged pair", async () => {
    const harness = createHarness({
      uploadsOutcome: {
        status: "error",
        response: notFoundResult("gone", "stage them again"),
      },
    });

    const error = errorOf(await harness.run(uploadsArgs()));

    expect(error.code).toBe("not_found");
    expect(harness.comparedWith).toHaveLength(0);
  });
});
