import * as v from "valibot";

import {
  MCP_LIST_DETAIL_INPUT,
  MCP_LIST_DETAIL_LEVELS,
  MCP_LIST_IDS_INPUT,
} from "@stll/api-contract/mcp-deprecated-aliases";
import type { McpListDetailLevel } from "@stll/api-contract/mcp-deprecated-aliases";

import { LIMITS } from "@/api/lib/limits";
import { structuredErrorResult } from "@/api/mcp/tool-utils";

/**
 * How every list tool names records and their depth: `ids` keeps the page to
 * the records named, and `detail: "full"` adds each record's `detail` to the
 * one record `ids` names. A tool declares both inputs through this module and
 * reads them through `resolveListSelection`, so the rule is stated once.
 */

/** `ids`: the records a page is kept to. `id` validates one of them. */
export const listIdsInput = <TId extends v.GenericSchema<string>>(id: TId) =>
  v.optional(
    v.pipe(
      v.array(id),
      v.nonEmpty(),
      v.maxLength(LIMITS.mcpListPageSizeMax),
      v.description('Only these ids; one id with detail "full".'),
    ),
  );

/** `detail`: how much of each record a page carries. */
export const listDetailInput = () =>
  v.optional(
    v.pipe(
      v.picklist(MCP_LIST_DETAIL_LEVELS),
      v.description(
        '"full" adds `detail` to the one record in ids. Default "summary".',
      ),
    ),
  );

type ListSelection =
  | { ok: true; ids: readonly string[] | undefined; full: string | undefined }
  | { ok: false; refusal: ReturnType<typeof structuredErrorResult> };

const refusal = (
  path: string,
  message: string,
  hint: string,
): ListSelection => ({
  ok: false,
  refusal: structuredErrorResult({
    code: "validation_error",
    message,
    issues: [{ path, message }],
    hint,
  }),
});

/**
 * The records a call selects. `full` is the one id to read in full, and is
 * set exactly when the call asked for `detail: "full"`: a full read answers
 * one record, so that several are read one call each.
 */
export const resolveListSelection = ({
  ids,
  detail,
  cursor,
}: {
  ids?: readonly string[] | undefined;
  detail?: McpListDetailLevel | undefined;
  cursor?: string | undefined;
}): ListSelection => {
  if (detail !== "full") {
    return { ok: true, ids, full: undefined };
  }
  if (cursor !== undefined) {
    // One record has no next page, and none of these records windows text.
    return refusal(
      "cursor",
      `cursor continues a listing; ${MCP_LIST_DETAIL_INPUT} "full" reads one record`,
      `Omit cursor, or omit ${MCP_LIST_DETAIL_INPUT} to continue the listing.`,
    );
  }
  const [id, ...others] = ids ?? [];
  if (id === undefined) {
    return refusal(
      MCP_LIST_DETAIL_INPUT,
      `${MCP_LIST_DETAIL_INPUT} "full" reads one record and needs its id in ${MCP_LIST_IDS_INPUT}`,
      `Pass ${MCP_LIST_IDS_INPUT} with one id, or omit ${MCP_LIST_DETAIL_INPUT} to list.`,
    );
  }
  if (others.length > 0) {
    return refusal(
      MCP_LIST_IDS_INPUT,
      `${MCP_LIST_DETAIL_INPUT} "full" reads one record per call`,
      `Read one id at a time: call once per id with ${MCP_LIST_DETAIL_INPUT} "full", or omit ${MCP_LIST_DETAIL_INPUT} for a summary of all of them.`,
    );
  }
  return { ok: true, ids: [id], full: id };
};
