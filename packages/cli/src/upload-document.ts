import { Result } from "better-result";
import { open } from "node:fs/promises";
import path from "node:path";

import {
  actionAdmissionRefusalLines,
  type CliActionAdmissionRefusal,
  readCliActionAdmissionRefusal,
  readHttpActionAdmissionRefusal,
} from "./action-admission-refusal.js";
import { inferFileMimeType } from "./file-mime-type.js";
import { formatCapabilityCommand } from "./generate-capability-tree.js";
import {
  buildDocumentVersionUploadReservationInput,
  buildUploadAbortInput,
  buildUploadFinalizeInput,
  DOCUMENT_UPLOAD_MIN_BYTES_PER_SECOND,
  DOCUMENT_UPLOAD_PUT_TIMEOUT_MS,
  DOCUMENT_VERSION_UPLOAD_TRANSPORT,
  UPLOAD_DOCUMENT_MAX_BYTES,
} from "./generated/document-version-upload-transport.js";
import { MCP_CAPABILITY_EXECUTORS } from "./generated/mcp-contract.js";
import type { CallToolResult, McpClientError } from "./mcp-client.js";
import { callTool } from "./mcp-client.js";
import { parsePayload } from "./run-leaf-command.js";
import { sha256Hex as hashSha256Hex } from "./sha256.js";

const LIST_PROPERTIES_CAPABILITY = "properties.list";
const UPLOAD_CAPABILITIES = {
  abort: DOCUMENT_VERSION_UPLOAD_TRANSPORT.capability.abort,
  create: DOCUMENT_VERSION_UPLOAD_TRANSPORT.capability.reserve,
  finalize: DOCUMENT_VERSION_UPLOAD_TRANSPORT.capability.finalize,
  listProperties: LIST_PROPERTIES_CAPABILITY,
} as const;
export const UPLOAD_DOCUMENT_CAPABILITY_IDS: readonly string[] =
  Object.values(UPLOAD_CAPABILITIES);
type UploadCapability =
  | (typeof DOCUMENT_VERSION_UPLOAD_TRANSPORT.capability)[keyof typeof DOCUMENT_VERSION_UPLOAD_TRANSPORT.capability]
  | typeof LIST_PROPERTIES_CAPABILITY;

const UPLOAD_CAPABILITY_ACCESS = {
  [UPLOAD_CAPABILITIES.abort]: "write",
  [UPLOAD_CAPABILITIES.create]: "write",
  [UPLOAD_CAPABILITIES.finalize]: "write",
  [UPLOAD_CAPABILITIES.listProperties]: "read",
} as const satisfies Record<
  UploadCapability,
  keyof typeof MCP_CAPABILITY_EXECUTORS
>;

const UPLOAD_PURPOSE = {
  createEntity: "entity_create",
} as const;
type DocumentUploadPolicy = {
  readonly maxBytes: number;
  readonly minimumBytesPerSecond: number;
  readonly putTimeoutMs: typeof DOCUMENT_UPLOAD_PUT_TIMEOUT_MS;
};

export const DOCUMENT_UPLOAD_POLICY: DocumentUploadPolicy = {
  maxBytes: UPLOAD_DOCUMENT_MAX_BYTES,
  minimumBytesPerSecond: DOCUMENT_UPLOAD_MIN_BYTES_PER_SECOND,
  putTimeoutMs: DOCUMENT_UPLOAD_PUT_TIMEOUT_MS,
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export type LocalFile = {
  bytes: Uint8Array;
  mimeType: string;
  name: string;
  sha256Hex: string;
};

type UploadDocumentBaseInput = {
  filePath: string;
  mimeType: string | undefined;
  name: string | undefined;
  workspaceId: string;
};

export type UploadDocumentInput = UploadDocumentBaseInput &
  (
    | {
        target: "new_document";
        parentId: string | undefined;
        propertyId: string | undefined;
      }
    | { target: "new_version"; entityId: string }
  );

export type UploadFailure =
  | { type: "local"; message: string }
  | { type: "client"; error: McpClientError }
  | { type: "tool"; result: CallToolResult }
  | {
      type: "server-response";
      message: string;
      cleanupWarning?: string | undefined;
    }
  | {
      type: "put";
      message: string;
      admission?: CliActionAdmissionRefusal;
      cleanupWarning: string | undefined;
    }
  | {
      type: "finalize";
      failure:
        | { type: "client"; error: McpClientError }
        | { type: "tool"; result: CallToolResult }
        | { type: "server-response"; message: string };
      uploadId: string;
    };

export type CapabilityInvocation =
  | { status: "ok"; payload: unknown }
  | { status: "client-error"; error: McpClientError }
  | { status: "tool-error"; result: CallToolResult };

export type UploadDocumentDependencies = {
  invoke: (
    capability: UploadCapability,
    input: Record<string, unknown>,
    confirm?: true,
  ) => Promise<CapabilityInvocation>;
  put: (request: {
    bytes: Uint8Array;
    headers: Readonly<Record<string, string>>;
    url: string;
  }) => Promise<Result<void, string | CliActionAdmissionRefusal>>;
  readLocalFile: (filePath: string) => Promise<Result<LocalFile, string>>;
};

export const readBoundedLocalFile = async (
  filePath: string,
): Promise<Result<LocalFile, string>> => {
  const opened = await Result.tryPromise({
    try: async () => await open(filePath, "r"),
    catch: (cause) => cause,
  });
  if (Result.isError(opened)) {
    return Result.err(`Could not open ${filePath}`);
  }

  const handle = opened.value;
  const read = await Result.tryPromise({
    try: async () => {
      const stats = await handle.stat();
      if (!stats.isFile()) {
        return Result.err("The upload path is not a regular file");
      }
      if (stats.size < 1) {
        return Result.err("The upload file must contain at least one byte");
      }
      if (stats.size > DOCUMENT_UPLOAD_POLICY.maxBytes) {
        return Result.err(
          `The upload file exceeds the ${DOCUMENT_UPLOAD_POLICY.maxBytes}-byte document limit`,
        );
      }

      const bytes = Buffer.allocUnsafe(stats.size);
      let offset = 0;
      while (offset < bytes.length) {
        const chunk = await handle.read(
          bytes,
          offset,
          bytes.length - offset,
          offset,
        );
        if (chunk.bytesRead === 0) {
          return Result.err("The upload file changed while it was being read");
        }
        offset += chunk.bytesRead;
      }

      const extra = Buffer.allocUnsafe(1);
      const trailing = await handle.read(extra, 0, 1, offset);
      if (trailing.bytesRead !== 0) {
        return Result.err("The upload file changed while it was being read");
      }

      return Result.ok({
        bytes,
        mimeType: inferFileMimeType(filePath),
        name: path.basename(filePath),
        sha256Hex: hashSha256Hex(bytes),
      });
    },
    catch: (cause) => cause,
  });
  await handle.close();

  if (Result.isError(read)) {
    return Result.err(`Could not read ${filePath}`);
  }
  return read.value;
};

export const putPresignedObject = async ({
  bytes,
  headers,
  url,
}: {
  bytes: Uint8Array;
  headers: Readonly<Record<string, string>>;
  url: string;
}): Promise<Result<void, string | CliActionAdmissionRefusal>> => {
  const parsedUrl = Result.try(() => new URL(url));
  if (
    Result.isError(parsedUrl) ||
    (parsedUrl.value.protocol !== "https:" &&
      parsedUrl.value.protocol !== "http:")
  ) {
    return Result.err("The server returned an invalid presigned upload URL");
  }

  const response = await Result.tryPromise({
    try: async () =>
      await fetch(parsedUrl.value, {
        method: "PUT",
        headers,
        body: bytes,
        signal: AbortSignal.timeout(DOCUMENT_UPLOAD_POLICY.putTimeoutMs),
      }),
    catch: (cause) => cause,
  });
  if (Result.isError(response)) {
    return Result.err(
      `The presigned PUT failed: ${response.error instanceof Error ? response.error.message : "network error"}`,
    );
  }
  if (!response.value.ok) {
    const admission = await readHttpActionAdmissionRefusal(response.value);
    if (admission !== undefined) {
      return Result.err(admission);
    }
    return Result.err(
      `The presigned PUT returned HTTP ${response.value.status}`,
    );
  }
  return Result.ok(undefined);
};

type InvokeCapabilityToolOptions = {
  serverUrl: string;
  token: string;
  access: keyof typeof MCP_CAPABILITY_EXECUTORS;
  capability: string;
  input: Record<string, unknown>;
  confirm: true | undefined;
  timeoutMs?: number | undefined;
};

/** Runs one capability through its executor tool, as a typed outcome. */
export const invokeCapabilityTool = async ({
  serverUrl,
  token,
  access,
  capability,
  input,
  confirm,
  timeoutMs,
}: InvokeCapabilityToolOptions): Promise<CapabilityInvocation> => {
  const called = await callTool({
    serverUrl,
    token,
    name: MCP_CAPABILITY_EXECUTORS[access],
    args: {
      capability,
      input,
      ...(confirm === true ? { confirm: true } : {}),
    },
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
  if (Result.isError(called)) {
    return { status: "client-error", error: called.error };
  }
  if (called.value.isError === true) {
    return { status: "tool-error", result: called.value };
  }
  return { status: "ok", payload: parsePayload(called.value) };
};

export const createUploadDocumentDependencies = ({
  serverUrl,
  token,
}: {
  serverUrl: string;
  token: string;
}): UploadDocumentDependencies => ({
  invoke: async (capability, input, confirm) =>
    await invokeCapabilityTool({
      serverUrl,
      token,
      access: UPLOAD_CAPABILITY_ACCESS[capability],
      capability,
      input,
      confirm,
    }),
  put: putPresignedObject,
  readLocalFile: readBoundedLocalFile,
});

export const invocationFailure = (
  invocation: Exclude<CapabilityInvocation, { status: "ok" }>,
): Extract<UploadFailure, { type: "client" | "tool" }> => {
  if (invocation.status === "client-error") {
    return { type: "client", error: invocation.error };
  }
  return { type: "tool", result: invocation.result };
};

const resolveFilePropertyId = async ({
  dependencies,
  workspaceId,
}: {
  dependencies: UploadDocumentDependencies;
  workspaceId: string;
}): Promise<Result<string, UploadFailure>> => {
  const listed = await dependencies.invoke(UPLOAD_CAPABILITIES.listProperties, {
    params: { matterId: workspaceId },
  });
  if (listed.status !== "ok") {
    return Result.err(invocationFailure(listed));
  }
  if (!Array.isArray(listed.payload)) {
    return Result.err({
      type: "server-response",
      message: "properties.list returned an unexpected response",
    });
  }

  const filePropertyIds = listed.payload.flatMap((property): string[] => {
    if (!isRecord(property) || typeof property["id"] !== "string") {
      return [];
    }
    const content = property["content"];
    return isRecord(content) && content["type"] === "file"
      ? [property["id"]]
      : [];
  });
  const onlyFilePropertyId = filePropertyIds.at(0);
  if (filePropertyIds.length === 1 && onlyFilePropertyId !== undefined) {
    return Result.ok(onlyFilePropertyId);
  }
  if (filePropertyIds.length === 0) {
    return Result.err({
      type: "server-response",
      message: `No file property exists in this matter; pass --property-id after inspecting '${formatCapabilityCommand(UPLOAD_CAPABILITIES.listProperties)}'`,
    });
  }
  return Result.err({
    type: "server-response",
    message:
      "More than one file property exists in this matter; pass --property-id explicitly",
  });
};

export type UploadReservation = {
  headers: Record<string, string>;
  uploadId: string;
  url: string;
};

const parseUploadReservation = (payload: unknown): UploadReservation | null => {
  if (
    !isRecord(payload) ||
    typeof payload["uploadId"] !== "string" ||
    typeof payload["url"] !== "string" ||
    !isRecord(payload["headers"])
  ) {
    return null;
  }
  const headers = Object.entries(payload["headers"]);
  if (
    !headers.every(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    )
  ) {
    return null;
  }
  return {
    headers: Object.fromEntries(headers),
    uploadId: payload["uploadId"],
    url: payload["url"],
  };
};

export const completePresignedUpload = async ({
  capability,
  reserved,
  bytes,
  put,
}: {
  readonly capability: string;
  readonly reserved: CapabilityInvocation;
  readonly bytes: Uint8Array;
  readonly put: (request: {
    bytes: Uint8Array;
    headers: Readonly<Record<string, string>>;
    url: string;
  }) => Promise<Result<void, string | CliActionAdmissionRefusal>>;
}): Promise<
  Result<UploadReservation, Exclude<UploadFailure, { type: "finalize" }>>
> => {
  if (reserved.status !== "ok") {
    return Result.err(invocationFailure(reserved));
  }
  const reservation = parseUploadReservation(reserved.payload);
  if (reservation === null) {
    return Result.err({
      type: "server-response",
      message: `${capability} returned an unexpected response`,
    });
  }
  const putResult = await put({
    bytes,
    headers: reservation.headers,
    url: reservation.url,
  });
  if (Result.isError(putResult)) {
    return Result.err({
      type: "put",
      message:
        typeof putResult.error === "string"
          ? putResult.error
          : putResult.error.message,
      ...(typeof putResult.error === "string"
        ? {}
        : { admission: putResult.error }),
      cleanupWarning: undefined,
    });
  }
  return Result.ok(reservation);
};

const abortUpload = async ({
  dependencies,
  uploadId,
  workspaceId,
}: {
  dependencies: UploadDocumentDependencies;
  uploadId: string;
  workspaceId: string;
}): Promise<string | undefined> => {
  const aborted = await dependencies.invoke(
    UPLOAD_CAPABILITIES.abort,
    buildUploadAbortInput({ uploadId, workspaceId }),
    true,
  );
  if (aborted.status === "ok") {
    return undefined;
  }
  const admission =
    aborted.status === "client-error"
      ? aborted.error.admission
      : readCliActionAdmissionRefusal(parsePayload(aborted.result));
  const recovery = `Cleanup failed for reserved upload ${uploadId}; run '${formatCapabilityCommand(UPLOAD_CAPABILITIES.abort)} --matter-id ${workspaceId} --upload-id ${uploadId} --yes'`;
  return admission === undefined
    ? recovery
    : `${recovery}\n${actionAdmissionRefusalLines(admission).join("\n")}`;
};

/**
 * Run the document upload state machine. Finalization is reachable only after a
 * successful PUT; every known reservation that fails before that point is
 * explicitly abandoned. A finalize failure is deliberately retryable and does
 * not destroy the staged object.
 */
export const uploadDocument = async ({
  dependencies,
  input,
}: {
  dependencies: UploadDocumentDependencies;
  input: UploadDocumentInput;
}): Promise<Result<unknown, UploadFailure>> => {
  const localFile = await dependencies.readLocalFile(input.filePath);
  if (Result.isError(localFile)) {
    return Result.err({ type: "local", message: localFile.error });
  }

  let reservationInput: {
    body: Record<string, unknown>;
    params: { matterId: string };
  };
  if (input.target === "new_version") {
    reservationInput = buildDocumentVersionUploadReservationInput({
      entityId: input.entityId,
      file: {
        name: input.name ?? localFile.value.name,
        mimeType: input.mimeType ?? localFile.value.mimeType,
        size: localFile.value.bytes.byteLength,
        sha256Hex: localFile.value.sha256Hex,
      },
      workspaceId: input.workspaceId,
    });
  } else {
    const propertyId =
      input.propertyId === undefined
        ? await resolveFilePropertyId({
            dependencies,
            workspaceId: input.workspaceId,
          })
        : Result.ok(input.propertyId);
    if (Result.isError(propertyId)) {
      return propertyId;
    }

    const body: Record<string, unknown> = {
      purpose: UPLOAD_PURPOSE.createEntity,
      propertyId: propertyId.value,
      name: input.name ?? localFile.value.name,
      mimeType: input.mimeType ?? localFile.value.mimeType,
      size: localFile.value.bytes.byteLength,
      sha256Hex: localFile.value.sha256Hex,
    };
    if (input.parentId !== undefined) {
      body["parentId"] = input.parentId;
    }
    reservationInput = {
      body,
      params: { matterId: input.workspaceId },
    };
  }

  const created = await dependencies.invoke(
    UPLOAD_CAPABILITIES.create,
    reservationInput,
  );
  if (created.status !== "ok") {
    return Result.err(invocationFailure(created));
  }
  const reservation = parseUploadReservation(created.payload);
  if (reservation === null) {
    const uploadId =
      isRecord(created.payload) &&
      typeof created.payload["uploadId"] === "string"
        ? created.payload["uploadId"]
        : undefined;
    if (uploadId !== undefined) {
      const cleanupWarning = await abortUpload({
        dependencies,
        uploadId,
        workspaceId: input.workspaceId,
      });
      return Result.err({
        type: "server-response",
        message: "uploads.create returned an unexpected response",
        cleanupWarning,
      });
    }
    return Result.err({
      type: "server-response",
      message: "uploads.create returned an unexpected response",
    });
  }

  const put = await dependencies.put({
    bytes: localFile.value.bytes,
    headers: reservation.headers,
    url: reservation.url,
  });
  if (Result.isError(put)) {
    const cleanupWarning = await abortUpload({
      dependencies,
      uploadId: reservation.uploadId,
      workspaceId: input.workspaceId,
    });
    return Result.err({
      type: "put",
      message: typeof put.error === "string" ? put.error : put.error.message,
      ...(typeof put.error === "string" ? {} : { admission: put.error }),
      cleanupWarning,
    });
  }

  const finalized = await dependencies.invoke(
    UPLOAD_CAPABILITIES.finalize,
    buildUploadFinalizeInput({
      uploadId: reservation.uploadId,
      workspaceId: input.workspaceId,
    }),
  );
  if (finalized.status !== "ok") {
    return Result.err({
      type: "finalize",
      failure: invocationFailure(finalized),
      uploadId: reservation.uploadId,
    });
  }
  if (!isRecord(finalized.payload)) {
    return Result.err({
      type: "finalize",
      failure: {
        type: "server-response",
        message: "uploads.update returned an unexpected response",
      },
      uploadId: reservation.uploadId,
    });
  }
  return Result.ok(finalized.payload);
};
