import {
  getToolUiResourceUri,
  McpUiToolMetaSchema,
} from "@modelcontextprotocol/ext-apps/app-bridge";
import { panic, Result } from "better-result";
import { describe, expect, mock, test } from "bun:test";

import { createSha256 } from "@stll/sha256/node";

import type { captureError } from "@/api/lib/analytics/capture";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { toSafeId } from "@/api/lib/branded-types";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { withDeprecatedInputAliasSchema } from "@/api/mcp/deprecated-aliases";
import {
  DOCUMENT_UPLOAD_APP_RESOURCE_URI,
  uploadRemoteDocumentVersion,
} from "@/api/mcp/document-file-upload";
import {
  DOCUMENT_TOOL_DEFINITIONS,
  DOCUMENT_TOOL_SET,
} from "@/api/mcp/document-tools";
import { toMcpTools } from "@/api/mcp/gateway/list-tools";
import { getStaticMcpToolOutputContract } from "@/api/mcp/static-tool-definitions";
import { errorResult, serializeToolResult } from "@/api/mcp/tool-utils";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { authorizedMcpContextForTest } from "@/api/tests/helpers/authorized-mcp-context";
import { modelViewOf } from "@/api/tests/helpers/mcp-model-view";
import {
  mcpToolHandler,
  uncheckedMcpToolHandler,
} from "@/api/tests/helpers/mcp-tool-args";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { transactionDouble } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";

const emptyScopedDb: AuthorizedMcpRequestContext["scopedDb"] = async (run) =>
  await run(transactionDouble({}));
const noopRecorder = asTestRaw<AuditRecorder>(async () => undefined);

const createContext = (): AuthorizedMcpRequestContext => {
  const workspaceId = toSafeId<"workspace">(
    "00000000-0000-4000-8000-000000000001",
  );
  const safeDb = toSafeDbMock(emptyScopedDb);
  return authorizedMcpContextForTest({
    accessibleWorkspaceIds: [workspaceId],
    accessibleWorkspaceIdSet: new Set([workspaceId]),
    accessibleWorkspaceStatusById: new Map([[workspaceId, "active"]]),
    accessibleWorkspaces: [{ id: workspaceId, status: "active" }],
    grantedScopes: [
      "stella:read",
      "stella:documents_write",
      "stella:matters_write",
    ],
    memberRole: "owner",
    organizationId: toSafeId<"organization">(
      "00000000-0000-4000-8000-000000000002",
    ),
    request: new Request("https://stella.example/mcp"),
    thirdPartyOutboundPermit: grantThirdPartyOutboundPermit(),
    recordAuditEvent: noopRecorder,
    safeDb,
    scopedDb: emptyScopedDb,
    userId: toSafeId<"user">("00000000-0000-4000-8000-000000000003"),
    userEmail: "standard@example.test",
  });
};

describe("document file upload surface", () => {
  test("keeps host-file uploads UI-free and isolates the portable picker", () => {
    const uploadDefinition = DOCUMENT_TOOL_DEFINITIONS.find(
      ({ name }) => name === "upload_document_version",
    );
    const pickerDefinition = DOCUMENT_TOOL_DEFINITIONS.find(
      ({ name }) => name === "open_document_version_upload",
    );
    if (!uploadDefinition || !pickerDefinition) {
      panic("Canonical upload and picker tool definitions are missing");
    }

    const listedUpload = toMcpTools([uploadDefinition]).at(0);
    expect(listedUpload?._meta).toMatchObject({
      "openai/fileParams": ["file"],
    });
    expect(listedUpload?._meta).not.toHaveProperty("ui");
    // The listing is the tool's own schema after the step that declares each
    // earlier input name beside its replacement, so a call under either name
    // is accepted; the tool itself still requires the document and the file.
    const listedUploadInput: unknown = listedUpload?.inputSchema;
    expect(listedUploadInput).toEqual(
      withDeprecatedInputAliasSchema(
        uploadDefinition.name,
        uploadDefinition.inputSchema,
      ),
    );
    expect(listedUpload?.inputSchema.required).toEqual(["file"]);
    expect(listedUpload?.inputSchema.properties).toHaveProperty("document_id");
    expect(listedUpload?.inputSchema.properties).toHaveProperty("entity_id");
    expect(uploadDefinition.inputSchema).toMatchObject({
      required: ["document_id", "file"],
      properties: {
        file: {
          required: ["download_url", "file_id"],
          properties: {
            download_url: { type: "string" },
            file_id: { type: "string" },
            mime_type: { type: "string" },
            file_name: { type: "string" },
          },
        },
      },
    });

    expect(listedUpload?.annotations?.destructiveHint).toBe(true);
    if (!("nonDestructiveReason" in pickerDefinition)) {
      panic("Canonical upload picker must state its non-modifying behavior");
    }
    expect(typeof pickerDefinition.nonDestructiveReason).toBe("string");
    expect(pickerDefinition.nonDestructiveReason).toContain(
      "without modifying",
    );
    const listedPicker = toMcpTools([pickerDefinition]).at(0);
    expect(listedPicker?.annotations?.destructiveHint).toBe(false);
    const parsedUi = McpUiToolMetaSchema.safeParse(listedPicker?._meta?.["ui"]);
    expect(parsedUi.success).toBe(true);
    if (!parsedUi.success) {
      panic("Upload picker UI metadata is invalid");
    }
    expect(getToolUiResourceUri({ _meta: { ui: parsedUi.data } })).toBe(
      DOCUMENT_UPLOAD_APP_RESOURCE_URI,
    );
    expect(listedPicker?._meta).toMatchObject({
      ui: { resourceUri: DOCUMENT_UPLOAD_APP_RESOURCE_URI },
    });
    expect(listedPicker?._meta).not.toHaveProperty("openai/fileParams");
    const listedPickerInput: unknown = listedPicker?.inputSchema;
    expect(listedPickerInput).toEqual(
      withDeprecatedInputAliasSchema(
        pickerDefinition.name,
        pickerDefinition.inputSchema,
      ),
    );
    expect(listedPicker?.inputSchema.required).toEqual([]);
    expect(listedPicker?.inputSchema.properties).toHaveProperty("document_id");
    expect(listedPicker?.inputSchema.properties).toHaveProperty("entity_id");
    expect(pickerDefinition.inputSchema).toMatchObject({
      required: ["document_id"],
    });
    expect(listedPicker?.inputSchema.properties).not.toHaveProperty("file");
  });

  test("returns the picker's next step in the result the model reads", async () => {
    const entityId = "00000000-0000-4000-8000-000000000010";
    const workspaceId = "00000000-0000-4000-8000-000000000001";
    const scopedDb: AuthorizedMcpRequestContext["scopedDb"] = async (run) =>
      await run(
        transactionDouble({
          query: {
            entities: {
              findFirst: async () => ({
                kind: "document",
                name: "agreement.docx",
                workspaceId,
              }),
            },
          },
        }),
      );

    const result = await mcpToolHandler(
      DOCUMENT_TOOL_SET,
      "open_document_version_upload",
    )({
      args: { document_id: entityId },
      context: { ...createContext(), safeDb: toSafeDbMock(scopedDb), scopedDb },
    });
    if ("egress" in result) {
      panic("The upload picker returns a finished result");
    }

    const seen = modelViewOf(
      serializeToolResult(
        result,
        getStaticMcpToolOutputContract("open_document_version_upload"),
      ),
    );
    expect(seen).toMatchObject({
      documentId: entityId,
      matterId: workspaceId,
    });
    expect(seen["nextStep"]).toContain("upload panel");
  });

  test("rejects a host-file upload before dispatch when the host omitted the file", async () => {
    const result = await uncheckedMcpToolHandler(
      DOCUMENT_TOOL_SET,
      "upload_document_version",
      "omits file, which the upload_document_version schema requires",
    )({
      args: {
        document_id: "00000000-0000-4000-8000-000000000010",
      },
      context: createContext(),
    });

    expect(result).toMatchObject({
      status: "error",
      error: {
        type: "structured",
        code: "validation_error",
      },
    });
  });

  test.each(["agreement body", "Příliš žluťoučký kůň 📄 中文", "e\u0301"])(
    "bridges host bytes with the former SHA-256 reservation digest: %j",
    async (text) => {
      const bytes = new TextEncoder().encode(text);
      const invocations: Record<string, unknown>[] = [];

      const result = await uploadRemoteDocumentVersion({
        context: createContext(),
        entityId: "00000000-0000-4000-8000-000000000010",
        file: {
          download_url: "https://files.example/agreement.docx",
          file_id: "file_123",
          file_name: "agreement.docx",
          mime_type:
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        },
        workspaceId: "00000000-0000-4000-8000-000000000001",
        dependencies: {
          abort: mock(async () => ({
            status: "ok" as const,
            payload: { aborted: true },
          })),
          captureCleanupFailure: mock(() => undefined),
          download: mock(async () =>
            Result.ok({
              body: bytes.buffer,
              headers: new Headers(),
              ok: true,
              status: 200,
            }),
          ),
          invoke: mock(async ({ args }: { args: Record<string, unknown> }) => {
            invocations.push(args);
            return args["capability"] === "uploads.create"
              ? ({
                  status: "ok",
                  payload: {
                    headers: { "content-type": "application/octet-stream" },
                    uploadId: "upload_123",
                    url: "https://storage.example/upload",
                  },
                } satisfies { status: "ok"; payload: unknown })
              : ({
                  status: "ok",
                  payload: {
                    finalizedResult: {
                      type: "entity_version",
                      entityId: "00000000-0000-4000-8000-000000000010",
                      entityVersionId: "version_123",
                      versionNumber: 2,
                      fileId: "file_456",
                      fileName: "agreement.docx",
                    },
                  },
                } satisfies { status: "ok"; payload: unknown });
          }),
          put: mock(async () => Result.ok(new Response(null, { status: 200 }))),
        },
      });

      expect(result).toMatchObject({
        egress: "structured",
        payload: {
          finalizedResult: {
            type: "entity_version",
            documentId: "00000000-0000-4000-8000-000000000010",
            versionId: "version_123",
            versionNumber: 2,
            fileId: "file_456",
            fileName: "agreement.docx",
          },
        },
      });
      expect(invocations.map((args) => args["capability"])).toEqual([
        "uploads.create",
        "uploads.update",
      ]);
      expect(invocations.at(0)).toMatchObject({
        input: {
          body: {
            purpose: "entity_version",
            sha256Hex: createSha256().update(bytes).digest("hex"),
            size: bytes.byteLength,
          },
        },
      });
    },
  );

  test("stops before downloading when the request context has no permit", async () => {
    const download = mock(async () =>
      Result.ok({
        body: new ArrayBuffer(0),
        headers: new Headers(),
        ok: false,
        status: 500,
      }),
    );
    const result = await uploadRemoteDocumentVersion({
      context: { ...createContext(), thirdPartyOutboundPermit: undefined },
      entityId: "00000000-0000-4000-8000-000000000010",
      file: {
        download_url: "https://files.example/agreement.docx",
        file_id: "file_123",
      },
      workspaceId: "00000000-0000-4000-8000-000000000001",
      dependencies: {
        abort: mock(async () => ({
          status: "ok" as const,
          payload: { aborted: true },
        })),
        captureCleanupFailure: mock(() => undefined),
        download,
        invoke: mock(async () => ({
          status: "error" as const,
          result: errorResult("unexpected invocation"),
        })),
        put: mock(async () => Result.ok(new Response(null, { status: 200 }))),
      },
    });

    expect(result).toMatchObject({
      status: "error",
      error: { type: "structured", code: "permission_denied" },
    });
    expect(download).not.toHaveBeenCalled();
  });

  test("aborts the canonical reservation when the storage PUT fails", async () => {
    const capabilities: string[] = [];
    const aborted = mock(async () => ({
      status: "ok" as const,
      payload: { aborted: true },
    }));
    const result = await uploadRemoteDocumentVersion({
      context: createContext(),
      entityId: "00000000-0000-4000-8000-000000000010",
      file: {
        download_url: "https://files.example/agreement.docx",
        file_id: "file_123",
      },
      workspaceId: "00000000-0000-4000-8000-000000000001",
      dependencies: {
        abort: aborted,
        captureCleanupFailure: mock(() => undefined),
        download: mock(async () =>
          Result.ok({
            body: new TextEncoder().encode("bytes").buffer,
            headers: new Headers(),
            ok: true,
            status: 200,
          }),
        ),
        invoke: mock(async ({ args }: { args: Record<string, unknown> }) => {
          capabilities.push(String(args["capability"]));
          return {
            status: "ok",
            payload: {
              headers: {},
              uploadId: "upload_123",
              url: "https://storage.example/upload",
            },
          } satisfies { status: "ok"; payload: unknown };
        }),
        put: mock(async () => Result.ok(new Response(null, { status: 500 }))),
      },
    });

    expect(capabilities).toEqual(["uploads.create"]);
    expect(aborted).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ status: "error" });
  });

  test("reports a failed reservation cleanup without hiding the transfer failure", async () => {
    const captureCleanupFailure = mock(
      (_error: unknown, _options: Parameters<typeof captureError>[1]) =>
        undefined,
    );
    const result = await uploadRemoteDocumentVersion({
      context: createContext(),
      entityId: "00000000-0000-4000-8000-000000000010",
      file: {
        download_url: "https://files.example/agreement.docx",
        file_id: "file_123",
      },
      workspaceId: "00000000-0000-4000-8000-000000000001",
      dependencies: {
        abort: mock(async () => ({
          status: "error" as const,
          result: errorResult("abort failed"),
        })),
        captureCleanupFailure,
        download: mock(async () =>
          Result.ok({
            body: new TextEncoder().encode("bytes").buffer,
            headers: new Headers(),
            ok: true,
            status: 200,
          }),
        ),
        invoke: mock(async () => ({
          status: "ok" as const,
          payload: {
            headers: {},
            uploadId: "upload_123",
            url: "https://storage.example/upload",
          },
        })),
        put: mock(async () => Result.ok(new Response(null, { status: 500 }))),
      },
    });

    expect(result).toMatchObject({
      status: "error",
      error: {
        message: expect.stringContaining(
          "could not be transferred, and its reserved upload could not be cleaned up",
        ),
      },
    });
    expect(captureCleanupFailure).toHaveBeenCalledTimes(1);
    expect(captureCleanupFailure).toHaveBeenCalledWith(
      expect.any(Error),
      handlerErrorContext("abortCreatedReservation.failure", {
        source: "mcp_document_upload",
        uploadId: "upload_123",
        workspaceId: "00000000-0000-4000-8000-000000000001",
      }),
    );
  });

  test("abandons a malformed reservation when the upload id is recoverable", async () => {
    const aborted = mock(async () => ({
      status: "ok" as const,
      payload: { aborted: true },
    }));
    const result = await uploadRemoteDocumentVersion({
      context: createContext(),
      entityId: "00000000-0000-4000-8000-000000000010",
      file: {
        download_url: "https://files.example/agreement.docx",
        file_id: "file_123",
      },
      workspaceId: "00000000-0000-4000-8000-000000000001",
      dependencies: {
        abort: aborted,
        captureCleanupFailure: mock(() => undefined),
        download: mock(async () =>
          Result.ok({
            body: new TextEncoder().encode("bytes").buffer,
            headers: new Headers(),
            ok: true,
            status: 200,
          }),
        ),
        invoke: mock(async () => ({
          status: "ok" as const,
          payload: { uploadId: "upload_123" },
        })),
        put: mock(async () => Result.ok(new Response(null, { status: 200 }))),
      },
    });

    expect(aborted).toHaveBeenCalledWith({
      context: expect.any(Object),
      uploadId: "upload_123",
      workspaceId: "00000000-0000-4000-8000-000000000001",
    });
    expect(result).toMatchObject({ status: "error" });
  });
});
