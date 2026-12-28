import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import {
  CHAT_TOOL_EXECUTOR,
  CHAT_TOOL_EXECUTOR_METADATA_KEY,
} from "@stll/api-contract/chat";

import { normalizeStoredChatToolExecutor } from "@/api/handlers/chat/legacy-tool-compat";
import {
  createChatThirdPartyBoundary,
  deanonymizeUnknownStringsFromBoundary,
  prepareUnknownForThirdParty,
} from "@/api/handlers/chat/third-party-boundary";
import { storedWebSearches } from "@/api/handlers/chat/tools/stored-web-searches";
import type { ChatPart } from "@/api/handlers/chat/types";
import { toSafeId } from "@/api/lib/branded-types";
import { webSearchOutputSchema } from "@/api/lib/web-search/types";
import type { WebSearchOutput } from "@/api/lib/web-search/types";
import { anonymizeTextFields } from "@/api/mcp/anonymization";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

const OUTPUT: WebSearchOutput = {
  query: "deadlines",
  jurisdiction: "global",
  provider: "tavily",
  results: [
    {
      id: "call-0",
      url: "https://searched.invalid/page",
      title: "A page",
      snippet: "See also https://linked.invalid/page",
      source: "searched.invalid",
    },
  ],
};

const storedCall = (overrides: object) =>
  asTestRaw<ChatPart>({
    type: "tool-call",
    id: "call",
    name: "web_search",
    arguments: "{}",
    input: { query: "deadlines" },
    state: "complete",
    output: OUTPUT,
    metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: CHAT_TOOL_EXECUTOR.server },
    ...overrides,
  });

describe("the searches of a stored answer", () => {
  test("are the ones this server ran", () => {
    expect(storedWebSearches({ parts: [storedCall({})] })).toEqual([OUTPUT]);
  });

  test.each([
    {
      from: "the member's computer",
      call: {
        metadata: {
          [CHAT_TOOL_EXECUTOR_METADATA_KEY]: CHAT_TOOL_EXECUTOR.harness,
        },
      },
    },
    {
      from: "the browser",
      call: {
        metadata: {
          [CHAT_TOOL_EXECUTOR_METADATA_KEY]: CHAT_TOOL_EXECUTOR.client,
        },
      },
    },
    { from: "another tool", call: { name: "mcp__search__web_search" } },
  ])("leave out a result from $from", ({ call }) => {
    expect(storedWebSearches({ parts: [storedCall(call)] })).toEqual([]);
  });

  // Calls stored before their executor was recorded get it on load.
  test("are read from a call stored without its executor", () => {
    const loaded = normalizeStoredChatToolExecutor(
      storedCall({ metadata: undefined }),
    );
    expect(storedWebSearches({ parts: [loaded] })).toEqual([OUTPUT]);
  });

  test.each([
    { state: "is missing", output: undefined },
    { state: "failed", output: { error: "Web search failed" } },
    { state: "has another shape", output: { ...OUTPUT, extra: true } },
  ])("leave out a result that $state", ({ output }) => {
    expect(storedWebSearches({ parts: [storedCall({ output })] })).toEqual([]);
  });
});

/** The output an anonymized turn stores for `returned`, and its restorations. */
const storedAnonymized = async (returned: WebSearchOutput) => {
  const boundary = createChatThirdPartyBoundary({
    anonymizeFields: anonymizeTextFields,
    anonymizationScopeId: "scope",
    organizationId: toSafeId<"organization">("organization"),
    scopedDb: createScopedDbMock({}).scopedDb,
    sendMode: CHAT_SEND_MODE.anonymized,
    placeholderStore: { type: "none" },
    threadRestorations: [],
  });
  if (boundary.type === "raw") {
    return panic("The boundary is anonymized");
  }
  const sent = (
    await prepareUnknownForThirdParty({ boundary, value: returned })
  ).unwrap();
  return {
    output: v.parse(
      webSearchOutputSchema,
      deanonymizeUnknownStringsFromBoundary(boundary, sent),
    ),
    pairs: Array.from(boundary.redactionMap, ([placeholder, original]) => ({
      original,
      placeholder,
    })),
  };
};

describe("the searches of an anonymized answer", () => {
  const TITLE =
    'Harbourline Corp. (hereinafter "Harbourline") v. Tomáš Vrbický';
  const page = (url: string) => ({
    ...OUTPUT,
    results: OUTPUT.results.map((result) => ({ ...result, title: TITLE, url })),
  });
  const listed = async (url: string) => {
    const { output, pairs } = await storedAnonymized(page(url));
    return {
      addresses: storedWebSearches({
        metadata: { anonRestorations: { pairs } },
        parts: [storedCall({ output })],
      }).flatMap(({ results }) => results.map((result) => result.url)),
      stored: output.results.map((result) => result.url),
    };
  };

  test.each([
    "https://searched.invalid/find?q=Harbourline",
    "https://searched.invalid/Harbourline/page",
    "https://searched.invalid/find?q=Harbourline%20Corp.",
    "https://searched.invalid/find?q=Harbourline+Corp.",
  ])("leave out %s, which is stored in another spelling", async (url) => {
    const { addresses, stored } = await listed(url);
    // The anonymizer still writes one spelling for both names.
    expect(stored).not.toEqual([url]);
    expect(addresses).toEqual([]);
  });

  test("leave out an address naming a person, altered or not", async () => {
    const url = "https://searched.invalid/Jan%20Nov%C3%A1k";
    expect((await listed(url)).addresses).toEqual([]);
  });

  test("keep an address that names nobody", async () => {
    const url = "https://searched.invalid/deadlines?page=two";
    expect(await listed(url)).toEqual({ addresses: [url], stored: [url] });
  });
});
