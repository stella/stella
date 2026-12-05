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

const listedId = v.pipe(v.string(), v.uuid());

/**
 * `ids`: the records a page is kept to. `id` validates one of them, and is
 * passed only when the id carries metadata another surface reads.
 *
 * Both inputs are described in a few words and state no bound: every tool
 * that takes them says in its description what a full read of its record
 * adds, and the listing is read at connect, where each repeated sentence is
 * paid for once per tool. `resolveListSelection` refuses an empty or an
 * oversized list, with a hint.
 */
export const listIdsInput = (id: v.GenericSchema<string> = listedId) =>
  v.optional(v.pipe(v.array(id), v.description("Only these")));

/** `detail`: how much of each record a page carries. The first level is the default. */
export const listDetailInput = () =>
  v.optional(
    v.pipe(
      v.picklist(MCP_LIST_DETAIL_LEVELS),
      v.description("full: one id in ids"),
    ),
  );

/**
 * The page of a full read: the one record it named, out of what was listed
 * for it. The record is found by its id, never by its position, so a page
 * that holds anything else cannot have another record's detail attached.
 * `undefined` when the listing does not hold the record.
 */
export const fullReadPage = <TRecord extends { id: string }>(
  records: readonly TRecord[],
  id: string,
): [TRecord] | undefined => {
  const record = records.find((listed) => listed.id === id);
  return record === undefined ? undefined : [record];
};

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
  ids: listedIds,
  detail,
  cursor,
}: {
  ids?: readonly string[] | undefined;
  detail?: McpListDetailLevel | undefined;
  cursor?: string | undefined;
}): ListSelection => {
  // Every ids input is a uuid, which names the same record in either case;
  // the stored ids, and so the records a full read is matched against, are
  // lowercase.
  const ids = listedIds?.map((id) => id.toLowerCase());
  if (ids?.length === 0) {
    return refusal(
      MCP_LIST_IDS_INPUT,
      `${MCP_LIST_IDS_INPUT} names at least one record`,
      `Pass at least one id, or omit ${MCP_LIST_IDS_INPUT} to list every record.`,
    );
  }
  if (ids !== undefined && ids.length > LIMITS.mcpListPageSizeMax) {
    const most = String(LIMITS.mcpListPageSizeMax);
    return refusal(
      MCP_LIST_IDS_INPUT,
      `${MCP_LIST_IDS_INPUT} names at most ${most} records`,
      `Pass at most ${most} ids per call.`,
    );
  }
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
  const id = ids?.at(0);
  if (ids === undefined || id === undefined) {
    return refusal(
      MCP_LIST_DETAIL_INPUT,
      `${MCP_LIST_DETAIL_INPUT} "full" reads one record and needs its id in ${MCP_LIST_IDS_INPUT}`,
      `Pass ${MCP_LIST_IDS_INPUT} with one id, or omit ${MCP_LIST_DETAIL_INPUT} to list.`,
    );
  }
  if (ids.length > 1) {
    return refusal(
      MCP_LIST_IDS_INPUT,
      `${MCP_LIST_DETAIL_INPUT} "full" reads one record per call`,
      `Read one id at a time: call once per id with ${MCP_LIST_DETAIL_INPUT} "full", or omit ${MCP_LIST_DETAIL_INPUT} for a summary of all of them.`,
    );
  }
  return { ok: true, ids: [id], full: id };
};
