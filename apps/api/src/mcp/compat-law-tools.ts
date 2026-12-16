import * as v from "valibot";

import {
  SEARCH_PAGINATION_TRUNCATED_TIME_BUDGET,
  searchPageOutcome,
} from "@stll/api-contract/search";

import { LIMITS } from "@/api/lib/limits";
import {
  COMPAT_SEARCH_OUTPUT_SCHEMA,
  LAW_COMPAT_FETCH_OUTPUT_SCHEMA,
} from "@/api/mcp/compat-contract";
import {
  hasMoreCorpusPages,
  readCompatCorpus,
  resolveCompatCorpusScope,
} from "@/api/mcp/compat-corpus";
import {
  COMPAT_CORPUS_ID_HINT,
  COMPAT_CORPUS_ID_VOCABULARY,
  compatCorpusIdInputSchema,
  decodeCompatCorpusId,
} from "@/api/mcp/compat-ids";
import {
  COMPAT_PAIR_HOST_META,
  compatCorpusFetchResponse,
  compatSearchCursorError,
  compatSearchPageLimitResult,
  decodeCompatSearchCursor,
  encodeCompatSearchCursor,
  invalidCompatIdResult,
  LAW_COMPAT_SEARCH_CURSOR_MAX_LENGTH,
} from "@/api/mcp/compat-shared";
import { cursorInput, nullAsAbsent } from "@/api/mcp/input-schemas";
import { markMcpToolCallStillRunning } from "@/api/mcp/tool-call-outcome";
import type { McpToolDefinition, McpToolHandler } from "@/api/mcp/tool-types";
import { defineMcpToolSet } from "@/api/mcp/tool-types";
import { validationErrorResult } from "@/api/mcp/tool-utils";
import {
  defineMcpToolOutput,
  defineValibotMcpTool,
} from "@/api/mcp/valibot-tool-definition";
import { openMcpRead } from "@/api/mcp/write-tool-authority";

/**
 * The OpenAI-compatible `search`/`fetch` pair for the law audience.
 *
 * Same wire names as the default audience's pair, separate definitions and
 * separate handlers. A handler receives only `{ args, context }` and never the
 * request mode, so "corpus only" cannot be a branch inside the default
 * handler: it has to be a different function, and this is it. Nothing here
 * reads `context.accessibleWorkspaceIds`, the knowledge search provider, or
 * `extractedContent`, which is what makes the audience's claim that no matter
 * data is reachable a property of the code rather than of a conditional.
 */

const lawCompatSearchArgsSchema = nullAsAbsent(
  v.strictObject({
    query: v.pipe(
      v.string(),
      v.minLength(LIMITS.mcpNonEmptyMin),
      v.maxLength(LIMITS.searchQueryMaxLength),
      v.description("Search query"),
    ),
    cursor: cursorInput({
      maxLength: LAW_COMPAT_SEARCH_CURSOR_MAX_LENGTH,
      description: "nextCursor from the previous page",
    }),
  }),
);

const lawCompatFetchArgsSchema = nullAsAbsent(
  v.strictObject({
    id: compatCorpusIdInputSchema(
      `Result id from search. ${COMPAT_CORPUS_ID_VOCABULARY}`,
    ),
    cursor: cursorInput({
      description: "nextCursor from the previous window",
    }),
  }),
);

const LAW_COMPAT_TOOL_DEFINITIONS = [
  defineValibotMcpTool({
    consumesServices: false,
    annotations: {
      title: "Search",
      destructiveHint: false,
      readOnlyHint: true,
      openWorldHint: false,
    },
    access: "read",
    permissions: openMcpRead("public law corpus"),
    readClass: "public",
    anonymized: { exposure: "passthrough" },
    description:
      "Search the public legal corpus (case-law decisions and statutes) using " +
      "the OpenAI-compatible search tool shape, over every jurisdiction the corpus holds, " +
      `the organization's practice jurisdictions first. ${COMPAT_CORPUS_ID_VOCABULARY} Pass an id back to fetch verbatim. No ` +
      "matter, document, contact or billing data is reachable here. " +
      "Use `url` for the reader and `source_url` for the publisher.",
    feature: "FEATURE_PUBLIC_LAW",
    inputSchema: lawCompatSearchArgsSchema,
    _meta: COMPAT_PAIR_HOST_META,
    name: "search",
    scope: "stella:search",
  }),
  defineValibotMcpTool({
    consumesServices: false,
    annotations: {
      title: "Fetch",
      destructiveHint: false,
      readOnlyHint: true,
      openWorldHint: false,
    },
    access: "read",
    permissions: openMcpRead("public law corpus"),
    readClass: "public",
    anonymized: { exposure: "passthrough" },
    description:
      "Fetch one public-corpus document by id using the OpenAI-compatible fetch " +
      `tool shape. ${COMPAT_CORPUS_ID_VOCABULARY} A decision answers with its text, a ` +
      "statute with stored wording for today, and `metadata.kind` says which. Long text " +
      "is returned in windows; pass the returned nextCursor back as cursor to read more. " +
      "Use `url` for the reader and `source_url` for the publisher.",
    feature: "FEATURE_PUBLIC_LAW",
    inputSchema: lawCompatFetchArgsSchema,
    _meta: COMPAT_PAIR_HOST_META,
    name: "fetch",
    scope: "stella:read",
  }),
] as const satisfies readonly McpToolDefinition[];

const handleLawCompatSearchTool: McpToolHandler<
  v.InferInput<typeof COMPAT_SEARCH_OUTPUT_SCHEMA>
> = async ({ args, context }) => {
  const parsed = v.safeParse(lawCompatSearchArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  const { cursor, query } = parsed.output;

  const position = decodeCompatSearchCursor(cursor);
  if (position === null) {
    return compatSearchCursorError(cursor ?? "");
  }

  const pageLimitResult = compatSearchPageLimitResult("law");
  if (pageLimitResult !== null) {
    return pageLimitResult;
  }

  const corpus = await readCompatCorpus({
    context,
    ...(await resolveCompatCorpusScope(context)),
    cursors: position.corpus,
    query,
    retryNonce: position.retryNonce,
  });
  if (corpus.type === "failed") {
    return corpus.result;
  }
  if (corpus.type === "deadline") {
    // No hits yet and a cursor that retries the same page: an answer to ask
    // again, logged as still running rather than as a result.
    return markMcpToolCallStillRunning({
      egress: "compatSearch",
      paginationOutcome: SEARCH_PAGINATION_TRUNCATED_TIME_BUDGET,
      nextCursor: encodeCompatSearchCursor({
        matter: null,
        corpus: position.corpus,
        retryNonce: corpus.retryNonce,
      }),
      results: [],
    });
  }

  // The corpus results are public law, so the egress pipeline passes them
  // through as written; the plan still runs through it so both audiences
  // serialize the same way.
  const nextCursor = hasMoreCorpusPages(corpus.cursors)
    ? encodeCompatSearchCursor({ matter: null, corpus: corpus.cursors })
    : null;
  return {
    egress: "compatSearch",
    paginationOutcome: searchPageOutcome({
      hitCount: corpus.results.length,
      nextCursor,
      outcome: corpus.paginationOutcome,
    }),
    nextCursor,
    results: corpus.results,
  };
};

const handleLawCompatFetchTool: McpToolHandler<
  v.InferInput<typeof LAW_COMPAT_FETCH_OUTPUT_SCHEMA>
> = async ({ args, context }) => {
  const parsed = v.safeParse(lawCompatFetchArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues, COMPAT_CORPUS_ID_HINT);
  }
  const { cursor, id: rawId } = parsed.output;
  const compatId = decodeCompatCorpusId(rawId);
  if (compatId === null) {
    return invalidCompatIdResult(COMPAT_CORPUS_ID_HINT);
  }

  return await compatCorpusFetchResponse({ compatId, context, cursor });
};

const LAW_COMPAT_TOOL_HANDLERS = {
  fetch: handleLawCompatFetchTool,
  search: handleLawCompatSearchTool,
} satisfies Record<
  (typeof LAW_COMPAT_TOOL_DEFINITIONS)[number]["name"],
  McpToolHandler
>;

export const LAW_COMPAT_TOOL_SET = defineMcpToolSet(
  LAW_COMPAT_TOOL_DEFINITIONS,
  LAW_COMPAT_TOOL_HANDLERS,
  {
    fetch: defineMcpToolOutput(LAW_COMPAT_FETCH_OUTPUT_SCHEMA),
    search: defineMcpToolOutput(COMPAT_SEARCH_OUTPUT_SCHEMA),
  },
);
