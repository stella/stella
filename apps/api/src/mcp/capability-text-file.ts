import { Result } from "better-result";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { ownerSyntheticSessionAuthorityReader } from "@/api/lib/auth";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  FileDeliveryCapacityError,
  storeFileDelivery,
} from "@/api/lib/file-delivery/store";
import type { CarryTextFile } from "@/api/lib/file-delivery/text-file";
import { getTenantActionSizePolicy } from "@/api/lib/rate-limit/action-size-limits";
import type { McpRequestResources } from "@/api/mcp/context";

/** The most a text takes in a tool result, whatever the deployment allows. */
export const TOOL_RESULT_TEXT_MAX_BYTES = 1024 * 1024;

/** Room for the envelope around the text in the tool result. */
const RESULT_ENVELOPE_BYTES = 1024;

/** The text is a JSON string inside the JSON of its result. */
const fitsToolResult = (text: string): boolean => {
  const maximum = Math.min(
    getTenantActionSizePolicy()?.responseBytes ?? TOOL_RESULT_TEXT_MAX_BYTES,
    TOOL_RESULT_TEXT_MAX_BYTES,
  );
  return (
    text.length <= maximum &&
    Buffer.byteLength(JSON.stringify(JSON.stringify(text)), "utf-8") +
      RESULT_ENVELOPE_BYTES <=
      maximum
  );
};

type ToolResultTextFileOptions = {
  context: Pick<
    McpRequestResources,
    "organizationId" | "testDependencies" | "userId"
  >;
  scopedDb: ScopedDb;
  signal: AbortSignal;
};

/** Stores a text too long for a tool result, and answers with its link. */
export const toolResultTextFile =
  ({ context, scopedDb, signal }: ToolResultTextFileOptions): CarryTextFile =>
  async ({ text, fileName, contentType, rights, workspaceId }) => {
    if (fitsToolResult(text)) {
      return Result.ok(text);
    }
    const stored = await (
      context.testDependencies?.storeFileDelivery ?? storeFileDelivery
    )({
      bytes: new TextEncoder().encode(text),
      contentType,
      fileName,
      kind: "delivery",
      organizationId: context.organizationId,
      readSessionAuthority: ownerSyntheticSessionAuthorityReader,
      rights,
      scopedDb,
      signal,
      source: { kind: "background", reason: "MCP text file" },
      sourceWorkspaceId: workspaceId,
      userId: context.userId,
    });
    if (Result.isOk(stored)) {
      return Result.ok(stored.value.delivery);
    }
    const { cause } = stored.error;
    return Result.err(
      FileDeliveryCapacityError.is(cause)
        ? new HandlerError({
            status: 429,
            code: "rate_limited",
            message: "Temporary file storage is full.",
            hint: "Wait for older downloads to expire, then try again.",
            retryable: true,
          })
        : new HandlerError({
            status: 502,
            code: "upstream_unavailable",
            message: "The file could not be prepared for download.",
            hint: "Repeat the same call.",
            retryable: true,
            cause,
          }),
    );
  };
