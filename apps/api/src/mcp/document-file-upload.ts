import { Result } from "better-result";
import * as v from "valibot";

import { AGENT_INPUT_REFUSAL_REASON } from "@stll/agent-input";
import {
  buildDocumentVersionUploadReservationInput,
  buildUploadAbortInput,
  buildUploadFinalizeInput,
  DOCUMENT_VERSION_UPLOAD_TRANSPORT,
} from "@stll/api-contract";
import { MCP_CAPABILITY_EXECUTORS } from "@stll/api-contract/mcp-capability-executors";
import { createSha256 } from "@stll/sha256/bun";

import { captureError } from "@/api/lib/analytics/capture";
import { safeOutboundFetchBytes } from "@/api/lib/auth/authorized-outbound-fetch";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { putPresignedUpload } from "@/api/lib/s3-presign";
import { isRecord } from "@/api/lib/type-guards";
import { CAPABILITY_TOOL_HANDLERS } from "@/api/mcp/capability-tools";
import { nullAsAbsent, uuidInputSchema } from "@/api/mcp/input-schemas";
import { isMcpEgressPlan } from "@/api/mcp/tool-types";
import type {
  InternalToolErrorResult,
  InternalToolUnwordedValidationResult,
  TypedMcpToolResponse,
} from "@/api/mcp/tool-types";
import {
  internalFailureResult,
  structuredEgressPlan,
  structuredErrorResult,
} from "@/api/mcp/tool-utils";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";

export const DOCUMENT_UPLOAD_APP_RESOURCE_URI =
  DOCUMENT_VERSION_UPLOAD_TRANSPORT.resourceUri;

/**
 * ChatGPT's documented file-reference contract. This object is embedded in the
 * canonical static-tool input schema and is also the runtime validator: the
 * host adapter therefore cannot accept a shape different from `tools/list`.
 */
export const OPENAI_FILE_REFERENCE_SCHEMA = v.pipe(
  v.strictObject({
    download_url: v.pipe(
      v.string(),
      v.description(
        "Temporary URL supplied by the host for downloading the file",
      ),
    ),
    file_id: v.pipe(
      v.string(),
      v.description("Host-assigned identifier for the attached file"),
    ),
    mime_type: v.optional(
      v.pipe(v.string(), v.description("MIME type reported by the host")),
    ),
    file_name: v.optional(
      v.pipe(
        v.string(),
        v.description("Original file name reported by the host"),
      ),
    ),
  }),
  v.description("File reference supplied by a compatible MCP host"),
);

export const UPLOAD_DOCUMENT_VERSION_INPUT_SCHEMA = nullAsAbsent(
  v.strictObject({
    document_id: uuidInputSchema(
      "Existing document ID that will receive a new version",
    ),
    file: OPENAI_FILE_REFERENCE_SCHEMA,
  }),
);

export const OPEN_DOCUMENT_VERSION_UPLOAD_INPUT_SCHEMA = nullAsAbsent(
  v.strictObject({
    document_id: uuidInputSchema(
      "Existing document ID that will receive a new version",
    ),
  }),
);

/** What the upload route answers once the version is written. */
const FINALIZED_ENTITY_VERSION_SCHEMA = v.strictObject({
  finalizedResult: v.strictObject({
    type: v.literal("entity_version"),
    entityId: v.string(),
    entityVersionId: v.string(),
    versionNumber: v.pipe(v.number(), v.integer()),
    fileId: v.string(),
    fileName: v.string(),
  }),
});

/** The version as the tool returns it, its ids named as inputs take them. */
export const UPLOAD_DOCUMENT_VERSION_OUTPUT_SCHEMA = v.strictObject({
  finalizedResult: v.strictObject({
    type: v.literal("entity_version"),
    documentId: v.string(),
    versionId: v.string(),
    versionNumber: v.pipe(v.number(), v.integer()),
    fileId: v.string(),
    fileName: v.string(),
  }),
});

export type UploadDocumentVersionInput = v.InferOutput<
  typeof UPLOAD_DOCUMENT_VERSION_INPUT_SCHEMA
>;

type CapabilityResult =
  | { status: "ok"; payload: unknown }
  | {
      status: "error";
      result: InternalToolErrorResult | InternalToolUnwordedValidationResult;
    };

const invokeCapability = async ({
  args,
  context,
}: {
  args: Record<string, unknown>;
  context: AuthorizedMcpRequestContext;
}): Promise<CapabilityResult> => {
  const response = await CAPABILITY_TOOL_HANDLERS[
    MCP_CAPABILITY_EXECUTORS.write
  ]({
    args,
    context,
  });
  if (!isMcpEgressPlan(response)) {
    return response.status === "error"
      ? { status: "error", result: response }
      : {
          status: "error",
          result: internalFailureResult(
            new Error(
              "Upload capability returned an unexpected success result",
            ),
            "mcp.uploadCapability.unexpectedResult",
          ),
        };
  }
  if (response.egress !== "structured") {
    return {
      status: "error",
      result: internalFailureResult(
        new Error("Upload capability returned a non-structured egress plan"),
        "mcp.uploadCapability.nonStructuredResult",
      ),
    };
  }
  return { status: "ok", payload: response.payload };
};

type UploadReservation = {
  headers: Record<string, string>;
  uploadId: string;
  url: string;
};

const parseReservation = (payload: unknown): UploadReservation | null => {
  if (
    !isRecord(payload) ||
    typeof payload["uploadId"] !== "string" ||
    typeof payload["url"] !== "string" ||
    !isRecord(payload["headers"])
  ) {
    return null;
  }
  const headers: [string, string][] = [];
  for (const [key, value] of Object.entries(payload["headers"])) {
    if (typeof value !== "string") {
      return null;
    }
    headers.push([key, value]);
  }
  return {
    headers: Object.fromEntries(headers),
    uploadId: payload["uploadId"],
    url: payload["url"],
  };
};

const abortReservation = async ({
  context,
  uploadId,
  workspaceId,
}: {
  context: AuthorizedMcpRequestContext;
  uploadId: string;
  workspaceId: string;
}): Promise<CapabilityResult> =>
  await invokeCapability({
    context,
    args: {
      capability: DOCUMENT_VERSION_UPLOAD_TRANSPORT.capability.abort,
      confirm: true,
      input: buildUploadAbortInput({ uploadId, workspaceId }),
    },
  });

const putPresignedFile = async ({
  bytes,
  reservation,
}: {
  bytes: Uint8Array;
  reservation: UploadReservation;
}) =>
  await Result.tryPromise({
    try: async () =>
      await putPresignedUpload({
        bytes,
        headers: reservation.headers,
        timeoutMs: 60_000,
        url: reservation.url,
      }),
    catch: (cause) => cause,
  });

type DocumentFileUploadDependencies = {
  abort: typeof abortReservation;
  captureCleanupFailure: typeof captureError;
  download: typeof safeOutboundFetchBytes;
  invoke: typeof invokeCapability;
  put: typeof putPresignedFile;
};

const DEFAULT_DOCUMENT_FILE_UPLOAD_DEPENDENCIES = {
  abort: abortReservation,
  captureCleanupFailure: captureError,
  download: safeOutboundFetchBytes,
  invoke: invokeCapability,
  put: putPresignedFile,
} satisfies DocumentFileUploadDependencies;

type AbortReservationOutcome = { status: "aborted" } | { status: "failed" };

const abortCreatedReservation = async ({
  context,
  dependencies,
  uploadId,
  workspaceId,
}: {
  context: AuthorizedMcpRequestContext;
  dependencies: DocumentFileUploadDependencies;
  uploadId: string;
  workspaceId: string;
}): Promise<AbortReservationOutcome> => {
  const aborted = await Result.tryPromise({
    try: async () =>
      await dependencies.abort({ context, uploadId, workspaceId }),
    catch: (cause) => cause,
  });
  if (Result.isError(aborted)) {
    dependencies.captureCleanupFailure(
      aborted.error,
      handlerErrorContext("abortCreatedReservation.aborted_error", {
        source: "mcp_document_upload",
        uploadId,
        workspaceId,
      }),
    );
    return { status: "failed" };
  }
  if (aborted.value.status === "ok") {
    return { status: "aborted" };
  }

  dependencies.captureCleanupFailure(
    new Error("Document upload reservation cleanup failed", {
      cause: aborted.value.result,
    }),
    handlerErrorContext("abortCreatedReservation.failure", {
      source: "mcp_document_upload",
      uploadId,
      workspaceId,
    }),
  );
  return { status: "failed" };
};

const normalizedMimeType = (
  file: UploadDocumentVersionInput["file"],
  responseHeaders: Headers,
): string =>
  file.mime_type ??
  responseHeaders.get("content-type")?.split(";", 1).at(0)?.trim() ??
  "application/octet-stream";

/**
 * Bridge a host-provided temporary download URL into stella's existing
 * presign -> PUT -> finalize state machine. The bridge owns no persistence or
 * authorization rules; every state transition runs through the same generated
 * capabilities used by the web app and CLI.
 */
export const uploadRemoteDocumentVersion = async ({
  context,
  dependencies = DEFAULT_DOCUMENT_FILE_UPLOAD_DEPENDENCIES,
  entityId,
  file,
  workspaceId,
}: {
  context: AuthorizedMcpRequestContext;
  dependencies?: DocumentFileUploadDependencies;
  entityId: string;
  file: UploadDocumentVersionInput["file"];
  workspaceId: string;
}): Promise<
  TypedMcpToolResponse<
    v.InferInput<typeof UPLOAD_DOCUMENT_VERSION_OUTPUT_SCHEMA>
  >
> => {
  const permit = context.thirdPartyOutboundPermit;
  if (permit === undefined) {
    return structuredErrorResult({
      code: "permission_denied",
      message:
        "This tool reaches a third-party service and runs only as a direct tool call",
      hint: "Call the tool directly instead of from a script.",
    });
  }

  const downloaded = await dependencies.download({
    maxBytes: FILE_SIZE_LIMIT_BYTES.document,
    permit,
    timeoutMs: 60_000,
    url: file.download_url,
  });
  if (Result.isError(downloaded) || !downloaded.value.ok) {
    return structuredErrorResult({
      code: "validation_error",
      message: "The attached file could not be downloaded",
      hint: "Attach the file again and retry before its temporary download URL expires.",
      issues: [
        {
          path: "file.download_url",
          message: "The attached file could not be downloaded",
          reason: AGENT_INPUT_REFUSAL_REASON.notAdmitted,
        },
      ],
    });
  }
  if (downloaded.value.body.byteLength === 0) {
    return structuredErrorResult({
      code: "validation_error",
      message: "The attached file is empty",
      issues: [
        {
          path: "file.download_url",
          message: "The attached file is empty",
          reason: AGENT_INPUT_REFUSAL_REASON.outOfRange,
        },
      ],
    });
  }

  const bytes = new Uint8Array(downloaded.value.body);
  const sha256Hex = createSha256().update(bytes).digest("hex");
  const name = (file.file_name ?? file.file_id).slice(0, 255);
  const created = await dependencies.invoke({
    context,
    args: {
      capability: DOCUMENT_VERSION_UPLOAD_TRANSPORT.capability.reserve,
      input: buildDocumentVersionUploadReservationInput({
        entityId,
        file: {
          name,
          mimeType: normalizedMimeType(file, downloaded.value.headers),
          size: bytes.byteLength,
          sha256Hex,
        },
        workspaceId,
      }),
    },
  });
  if (created.status === "error") {
    return created.result;
  }
  const reservation = parseReservation(created.payload);
  if (reservation === null) {
    if (
      isRecord(created.payload) &&
      typeof created.payload["uploadId"] === "string"
    ) {
      await abortCreatedReservation({
        context,
        dependencies,
        uploadId: created.payload["uploadId"],
        workspaceId,
      });
    }
    return internalFailureResult(
      new Error("uploads.create returned an invalid reservation"),
      "mcp.documentUpload.invalidReservation",
    );
  }

  const put = await dependencies.put({ bytes, reservation });
  if (Result.isError(put) || !put.value.ok) {
    const cleanup = await abortCreatedReservation({
      context,
      dependencies,
      uploadId: reservation.uploadId,
      workspaceId,
    });
    return structuredErrorResult({
      code: "internal_error",
      message:
        cleanup.status === "aborted"
          ? "The attached file could not be transferred to stella storage"
          : "The attached file could not be transferred, and its reserved upload could not be cleaned up",
      retryable: true,
    });
  }

  const finalized = await dependencies.invoke({
    context,
    args: {
      capability: DOCUMENT_VERSION_UPLOAD_TRANSPORT.capability.finalize,
      input: buildUploadFinalizeInput({
        uploadId: reservation.uploadId,
        workspaceId,
      }),
    },
  });
  if (finalized.status === "error") {
    return finalized.result;
  }
  const parsedFinalized = v.safeParse(
    FINALIZED_ENTITY_VERSION_SCHEMA,
    finalized.payload,
  );
  if (!parsedFinalized.success) {
    return internalFailureResult(
      new Error("uploads.update returned an invalid entity-version result"),
      "mcp.documentUpload.invalidFinalizedResult",
    );
  }
  const {
    entityId: documentId,
    entityVersionId: versionId,
    ...version
  } = parsedFinalized.output.finalizedResult;
  return structuredEgressPlan({
    payload: {
      finalizedResult: { ...version, documentId, versionId },
    } satisfies v.InferInput<typeof UPLOAD_DOCUMENT_VERSION_OUTPUT_SCHEMA>,
    textFields: [],
  });
};
