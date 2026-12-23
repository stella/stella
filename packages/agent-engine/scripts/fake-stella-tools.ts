import { panic } from "better-result";
import * as v from "valibot";

import { fetchWithTimeout } from "@stll/fetch";

/**
 * The stella tools a fake harness finds on the MCP server its turn
 * registered. Each fake calls every one of them once, asking first where the
 * pinned release of its harness would.
 */

const LIST_TIMEOUT_MS = 10_000;

const ListedToolsSchema = v.object({
  result: v.object({
    tools: v.array(
      v.object({
        name: v.string(),
        annotations: v.optional(
          v.object({ readOnlyHint: v.optional(v.boolean()) }),
        ),
      }),
    ),
  }),
});

export const listedStellaTools = async (
  server: { url: string; token: string } | undefined,
) => {
  if (server === undefined) {
    return panic("No stella server registered");
  }
  const response = await fetchWithTimeout(server.url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${server.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {},
    }),
    timeout: { type: "total", ms: LIST_TIMEOUT_MS },
  });
  return v
    .parse(ListedToolsSchema, await response.json())
    .result.tools.map(({ name, annotations }) => ({
      name,
      readOnly: annotations?.readOnlyHint === true,
      /** Tells one tool's call from another's in what the member is shown. */
      arguments: { called: name },
    }));
};
