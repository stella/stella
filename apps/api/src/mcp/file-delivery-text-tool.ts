import { Result } from "better-result";
import * as v from "valibot";

import { READ_FILE_DELIVERY_TEXT_PROJECTION } from "@/api/lib/chat/projections";
import {
  ActionAdmissionError,
  actionAdmissionRefusal,
} from "@/api/lib/errors/action-admission-error";
import { fileDeliveryUrlSchema } from "@/api/lib/file-delivery/delivery";
import {
  FileDeliverySourceTooLarge,
  FileDeliverySourceUnavailable,
  readOwnedFileDelivery,
} from "@/api/lib/file-delivery/owned-source";
import {
  extractFileDeliveryText,
  FILE_DELIVERY_TEXT_MAX_BYTES,
  fileDeliveryTextCursorSchema,
} from "@/api/lib/file-delivery/text";
import { projectionPayload } from "@/api/lib/projection-totality";
import { sanitizeFilename } from "@/api/lib/sanitize-filename";
import { nullAsAbsent } from "@/api/mcp/input-schemas";
import type { McpToolHandler } from "@/api/mcp/tool-types";
import {
  internalFailureResult,
  notFoundResult,
  structuredErrorResult,
  toolDataResult,
  validationErrorResult,
} from "@/api/mcp/tool-utils";
import {
  defineChatProjectionMcpToolOutput,
  defineValibotMcpTool,
} from "@/api/mcp/valibot-tool-definition";

const inputSchema = nullAsAbsent(
  v.strictObject({
    download_url: fileDeliveryUrlSchema,
    text_cursor: v.pipe(
      fileDeliveryTextCursorSchema,
      v.description(
        "Pass the prior FileDelivery text.nextCursor, or 0 to start at the beginning.",
      ),
    ),
  }),
);

export const READ_FILE_DELIVERY_TEXT_TOOL_DEFINITION = defineValibotMcpTool({
  name: "read_file_delivery_text",
  scope: "stella:read",
  access: "read",
  accountAccess: "sandbox",
  consumesServices: true,
  permissions: { type: "all", permissions: { workspace: ["read"] } },
  readClass: "tenant",
  anonymized: { exposure: "excluded", reason: "dynamic_tenant_payload" },
  description:
    "Read a PDF or DOCX text page from a live file delivery you own. Pass the original downloadUrl as download_url and its text.nextCursor as text_cursor. This reads the original bytes without re-running the tool that made the file. To file the document, call save_document.",
  annotations: {
    title: "Read delivered file text",
    destructiveHint: false,
    openWorldHint: false,
    readOnlyHint: true,
  },
  inputSchema,
});

export const READ_FILE_DELIVERY_TEXT_OUTPUT_CONTRACT =
  defineChatProjectionMcpToolOutput(READ_FILE_DELIVERY_TEXT_PROJECTION);

type ReadFileDeliveryTextHandler = McpToolHandler<
  v.InferInput<typeof READ_FILE_DELIVERY_TEXT_PROJECTION>
>;

export const handleReadFileDeliveryText = (async (
  { args, context }: Parameters<ReadFileDeliveryTextHandler>[0],
  readFileDelivery = readOwnedFileDelivery,
) => {
  const parsed = v.safeParse(inputSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  const { download_url: url, text_cursor: cursor } = parsed.output;
  const file = await readFileDelivery({
    url,
    organizationId: context.organizationId,
    userId: context.userId,
    accessibleWorkspaceIds: context.accessibleWorkspaceIdSet,
    safeDb: context.safeDb,
    signal: context.request?.signal ?? AbortSignal.any([]),
    maxBytes: FILE_DELIVERY_TEXT_MAX_BYTES,
  });
  if (Result.isError(file)) {
    if (FileDeliverySourceTooLarge.is(file.error)) {
      return toolDataResult(
        projectionPayload(READ_FILE_DELIVERY_TEXT_PROJECTION, {
          text: { status: "too_large" },
        }),
      );
    }
    return FileDeliverySourceUnavailable.is(file.error)
      ? notFoundResult(
          file.error.message,
          "Use the original downloadUrl before expiry or request a fresh delivery.",
        )
      : internalFailureResult(file.error, "mcp.readFileDeliveryText.read");
  }
  const { bytes, contentType, fileName } = file.value;
  const text = await extractFileDeliveryText({
    bytes: new Uint8Array(bytes),
    contentType,
    fileName: sanitizeFilename(fileName),
    includeText: true,
    cursor,
  });
  // Load put the read off: the same call succeeds later, so the answer is the
  // retryable admission refusal every busy tool gives, not a text status.
  if (text.status === "deferred") {
    return structuredErrorResult(
      actionAdmissionRefusal(
        new ActionAdmissionError({
          message: "File text extraction is busy",
          reason: "busy",
          retryAfterMs: text.retryAfterMs,
        }),
      ),
    );
  }
  return toolDataResult(
    projectionPayload(READ_FILE_DELIVERY_TEXT_PROJECTION, { text }),
  );
}) satisfies ReadFileDeliveryTextHandler;
