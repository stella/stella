import { Result } from "better-result";

import type { RouteConfig } from "@/api/http/route";
import { ownerSyntheticSessionAuthorityReader } from "@/api/lib/auth";
import type { SafeId } from "@/api/lib/branded-types";
import {
  FileDeliveryCapacityError,
  storeFileDelivery,
} from "@/api/lib/file-delivery/store";
import { getTenantActionSizePolicy } from "@/api/lib/rate-limit/action-size-limits";
import { sanitizeFilename } from "@/api/lib/sanitize-filename";
import type { McpRequestContext } from "@/api/mcp/context";
import type { McpToolResponse } from "@/api/mcp/tool-types";
import {
  internalFailureResult,
  structuredErrorResult,
  untypedStructuredEgressPlan,
} from "@/api/mcp/tool-utils";

/** The most a text file takes in a tool result, whatever the deployment allows. */
const INLINE_TEXT_FILE_MAX_BYTES = 1024 * 1024;

/** Room for the envelope around the text in the tool result. */
const RESULT_ENVELOPE_BYTES = 1024;

/** The text is a JSON string inside the JSON of its result. */
const fitsToolResult = (text: string): boolean => {
  const maximum = Math.min(
    getTenantActionSizePolicy()?.responseBytes ?? INLINE_TEXT_FILE_MAX_BYTES,
    INLINE_TEXT_FILE_MAX_BYTES,
  );
  return (
    Buffer.byteLength(text, "utf-8") <= maximum &&
    Buffer.byteLength(JSON.stringify(JSON.stringify(text)), "utf-8") +
      RESULT_ENVELOPE_BYTES <=
      maximum
  );
};

type CapabilityTextFileOptions = {
  context: Pick<
    McpRequestContext,
    "organizationId" | "request" | "scopedDb" | "testDependencies" | "userId"
  >;
  file: RouteConfig["textFile"];
  result: unknown;
  workspaceId: SafeId<"workspace"> | undefined;
};

/**
 * A text file too large for a tool result, stored as a temporary download.
 * Null when the result is no text file or fits as it is.
 */
export const deliverLargeTextFile = async ({
  context,
  file,
  result,
  workspaceId,
}: CapabilityTextFileOptions): Promise<McpToolResponse | null> => {
  if (
    file === undefined ||
    typeof result !== "string" ||
    fitsToolResult(result)
  ) {
    return null;
  }
  const stored = await (
    context.testDependencies?.storeFileDelivery ?? storeFileDelivery
  )({
    bytes: new TextEncoder().encode(result),
    contentType: file.mediaType,
    fileName: sanitizeFilename(file.fileName),
    kind: "delivery",
    organizationId: context.organizationId,
    readSessionAuthority: ownerSyntheticSessionAuthorityReader,
    scopedDb: context.scopedDb,
    signal: context.request?.signal ?? AbortSignal.any([]),
    source: { kind: "background", reason: "MCP text file export" },
    sourceWorkspaceId: workspaceId,
    userId: context.userId,
  });
  if (Result.isOk(stored)) {
    return untypedStructuredEgressPlan({
      payload: stored.value.delivery,
      textFields: [],
    });
  }
  return stored.error.cause instanceof FileDeliveryCapacityError
    ? structuredErrorResult({
        code: "rate_limited",
        message: stored.error.cause.message,
        hint: "Wait for an earlier download to expire, then try again.",
        retryable: true,
      })
    : internalFailureResult(
        stored.error.cause,
        "mcp.deliverLargeTextFile.storeFileDelivery",
      );
};
