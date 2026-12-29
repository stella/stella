import { EventType } from "@tanstack/ai";
import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import * as v from "valibot";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import {
  CHAT_TOOL_EXECUTOR,
  CHAT_TOOL_EXECUTOR_METADATA_KEY,
} from "@stll/api-contract/chat";
import { assertProperty } from "@stll/property-testing";

import { mergeAnonRestorations } from "@/api/handlers/chat/chat-message-parts";
import {
  collectInitialRestorationPlaceholders,
  transformOutgoingStream,
} from "@/api/handlers/chat/stream-chat";
import {
  createChatThirdPartyBoundary,
  prepareMessagesForThirdParty,
  prepareToolsForThirdParty,
} from "@/api/handlers/chat/third-party-boundary";
import { storedWebSearches } from "@/api/handlers/chat/tools/stored-web-searches";
import {
  applyChatToolPolicy,
  CHAT_TOOL_POLICY_KIND,
} from "@/api/handlers/chat/tools/tool-policy";
import {
  createWebSearchTools,
  WEB_SEARCH_TOOL_NAME,
} from "@/api/handlers/chat/tools/web-search-tools";
import type { ChatAnonRestoration, ChatPart } from "@/api/handlers/chat/types";
import { toSafeId } from "@/api/lib/branded-types";
import { webSearchOutputSchema } from "@/api/lib/web-search/types";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

// An anonymized answer is stored with the originals put back, beside the
// pairs that say which texts those are. Readers of the pairs rely on them
// naming every text the restoration wrote, whenever its name first appeared.

const COMPANIES = [
  { full: "Harbourline Corp.", short: "Harbourline" },
  { full: "Borealis GmbH", short: "Borealis" },
  { full: "Cygnus s.r.o.", short: "Cygnus" },
] as const;
/** A name that itself holds a text spelled like a placeholder, as sent or
 *  under the token that stands for it. */
const NAME_WITH_TOKEN = String.raw`Fund \[[A-Z_]+_\d+\]`;
const NAME_WITH_ISSUED_TOKEN = "Fund [ORGANIZATION_1]";
const NAME = new RegExp(
  `${NAME_WITH_TOKEN}|${COMPANIES.flatMap(({ full, short }) => [full, short])
    .map((name) => name.replaceAll(".", () => String.raw`\.`))
    .join("|")}`,
  "gu",
);

/** Numbers each call from one and gives a company's names one placeholder,
 *  restored as its full name where that appears, as the pipeline does. */
const anonymizeCompanies = async ({ fields }: { fields: string[] }) => {
  const placeholders = new Map<string, string>();
  const redactionMap = new Map<string, string>();
  const anonymized = fields.map((field) =>
    field.replaceAll(NAME, (name) => {
      const { full, short } = COMPANIES.find((company) =>
        name.startsWith(company.short),
      ) ?? { full: name, short: name };
      const placeholder =
        placeholders.get(short) ??
        `[ORGANIZATION_${String(placeholders.size + 1)}]`;
      placeholders.set(short, placeholder);
      redactionMap.set(
        placeholder,
        fields.some((text) => text.includes(full)) ? full : short,
      );
      return placeholder;
    }),
  );
  return await Promise.resolve(
    Result.ok({
      entityCount: redactionMap.size,
      fields: anonymized,
      redactionMap,
    }),
  );
};

/** Text as someone other than the model writes it: names, and a text that
 *  only looks like a placeholder. */
const sourceText = fc
  .array(
    fc.constantFrom(
      ...COMPANIES.flatMap(({ full, short }) => [full, short]),
      "[ORGANIZATION_1]",
      "[ORGANIZATION_2]",
      NAME_WITH_ISSUED_TOKEN,
      "LITERAL_PLACEHOLDER_1",
      "deadline",
    ),
    { maxLength: 3 },
  )
  .map((words) => words.join(" and "));

/** What the model writes: words, and the nth name it was sent so far. */
const modelText = fc.array(
  fc.oneof(
    fc.constantFrom("deadline ", "for ", "PERSON_9 ", "[ORGANIZATION_99] "),
    fc.record({ bare: fc.boolean(), nth: fc.nat({ max: 5 }) }),
  ),
  { maxLength: 4 },
);
type ModelText = (string | { bare: boolean; nth: number })[];

const step = fc.oneof(
  fc.record({
    type: fc.constant("search" as const),
    titles: fc.array(sourceText, { maxLength: 2 }),
    urls: fc.array(sourceText, { minLength: 1, maxLength: 2 }),
  }),
  fc.record({
    type: fc.constantFrom(
      "call" as const,
      "reasoning" as const,
      "text" as const,
    ),
    text: modelText,
    size: fc.integer({ min: 1, max: 9 }),
  }),
);
type Step = typeof step extends fc.Arbitrary<infer T> ? T : never;

/** The pairs the thread's earlier answers stored. */
const threadHistory = fc
  .uniqueArray(
    fc.constantFrom(
      ...COMPANIES.map(({ full }) => full),
      NAME_WITH_ISSUED_TOKEN,
    ),
    { maxLength: 3 },
  )
  .map((originals) =>
    originals.map((original, index) => ({
      original,
      placeholder: `[ORGANIZATION_${String(index + 1)}]`,
    })),
  );

/** `text` in deltas of `size`, so names arrive split. */
const inDeltas = (text: string, size: number) =>
  size >= text.length
    ? [text]
    : Array.from({ length: Math.ceil(text.length / size) }, (_, index) =>
        text.slice(index * size, (index + 1) * size),
      );

type RestoredByPairsOptions = {
  key: string;
  names: {
    literals: ReadonlyMap<string, string>;
    pairs: readonly ChatAnonRestoration[];
  };
  value: unknown;
};

/** `value` with only what the pairs name put back. The model may drop a
 *  name's brackets in what it calls a tool with, and only there. */
const restoredByPairs = ({
  key,
  names: { literals, pairs },
  value,
}: RestoredByPairsOptions): unknown => {
  const bare = key.startsWith("input:") || key.startsWith("arguments:");
  const texts = new Map([
    ...literals,
    ...pairs.map(
      ({ original, placeholder }) => [placeholder, original] as const,
    ),
  ]);
  const text = JSON.stringify(value).replaceAll(
    bare ? /\[?\b[A-Z][A-Z_]*_\d+\b\]?/gu : /\[[A-Z][A-Z_]*_\d+\]/gu,
    (token) => {
      const named = texts.get(token) ?? texts.get(`[${token}]`);
      return named ?? token;
    },
  );
  return JSON.parse(text);
};

type RunRequestOptions = {
  /** What an earlier request stored of the answer this one continues. */
  answerSoFar?: string | undefined;
  message: string;
  steps: readonly Step[];
  threadRestorations: ChatAnonRestoration[];
};

/** One anonymized request: what the model and the tools sent, what the answer
 *  stores of it, and the pairs beside it. */
const runRequest = async ({
  answerSoFar,
  message,
  steps,
  threadRestorations,
}: RunRequestOptions) => {
  const boundary = createChatThirdPartyBoundary({
    anonymizeFields: anonymizeCompanies,
    anonymizationScopeId: "scope",
    organizationId: toSafeId<"organization">("organization"),
    scopedDb: createScopedDbMock({}).scopedDb,
    sendMode: CHAT_SEND_MODE.anonymized,
    placeholderStore: { type: "none" },
    threadRestorations,
  });
  if (boundary.type === "raw") {
    return panic("The boundary is anonymized");
  }
  const latestMessageId = "message";
  const messages = (
    await prepareMessagesForThirdParty({
      tools: {},
      boundary,
      messages: [
        {
          id: latestMessageId,
          role: "user",
          parts: [{ type: "text", content: message }],
        },
        ...(answerSoFar === undefined
          ? []
          : [
              {
                id: "answer",
                role: "assistant" as const,
                parts: [{ type: "text" as const, content: answerSoFar }],
              },
            ]),
      ],
    })
  ).unwrap();
  const searches: string[][] = [];
  const found = { titles: [""], urls: [""] };
  const { [WEB_SEARCH_TOOL_NAME]: searchTool } = createWebSearchTools({
    urlFetcher: null,
    webSearchProvider: {
      name: "tavily",
      search: async () =>
        await Promise.resolve({
          results: found.urls.map((url, index) => ({
            id: "result",
            snippet: "",
            source: "searched.invalid",
            title: found.titles[index] ?? "",
            url,
          })),
        }),
    },
  });
  const tools = prepareToolsForThirdParty({
    boundary,
    tools: {
      [WEB_SEARCH_TOOL_NAME]: applyChatToolPolicy(
        searchTool,
        CHAT_TOOL_POLICY_KIND.external,
      ),
    },
  });
  const runSearch = asTestRaw<
    (input: object, context: { toolCallId: string }) => Promise<unknown>
  >(tools[WEB_SEARCH_TOOL_NAME]?.execute ?? panic("No search to run"));

  const written = (text: ModelText, bare: "bare allowed" | "bracketed") => {
    const known = [...boundary.redactionMap.keys()];
    return text
      .map((piece) => {
        if (typeof piece === "string") {
          return piece;
        }
        const placeholder = known[piece.nth % Math.max(known.length, 1)] ?? "";
        return piece.bare && bare === "bare allowed"
          ? `${placeholder.slice(1, -1)} `
          : `${placeholder} `;
      })
      .join("");
  };

  const sent = new Map<string, unknown>();
  // Each step runs once the ones before it were stored, as in a live turn, so
  // the boundary learns names while the answer streams.
  const source = async function* () {
    for (const [index, current] of steps.entries()) {
      const id = `step-${String(index)}`;
      switch (current.type) {
        case "search": {
          found.titles = current.titles;
          found.urls = current.urls.map(
            (name) => `https://searched.invalid/${name}`,
          );
          searches.push(found.urls);
          const output = await runSearch(
            { query: "deadlines" },
            { toolCallId: id },
          );
          sent.set(`result:${id}`, output);
          sent.set(`output:${id}`, output);
          yield {
            type: EventType.TOOL_CALL_END,
            output,
            toolCallId: id,
          } as const;
          yield {
            type: EventType.TOOL_CALL_RESULT,
            content: JSON.stringify(output),
            messageId: id,
            toolCallId: id,
          } as const;
          break;
        }
        case "call": {
          const input = { text: written(current.text, "bare allowed") };
          sent.set(`input:${id}`, input);
          sent.set(`arguments:${id}`, JSON.stringify(input));
          // Only a bracketed name is held until it is whole; a bare one is
          // restored where it arrives in one delta.
          const size = current.text.some(
            (piece) => typeof piece !== "string" && piece.bare,
          )
            ? Number.POSITIVE_INFINITY
            : current.size;
          for (const delta of inDeltas(JSON.stringify(input), size)) {
            yield {
              type: EventType.TOOL_CALL_ARGS,
              delta,
              toolCallId: id,
            } as const;
          }
          yield {
            type: EventType.TOOL_CALL_END,
            input,
            toolCallId: id,
          } as const;
          break;
        }
        case "text":
        case "reasoning": {
          const text = written(current.text, "bracketed");
          sent.set(`text:${id}`, text);
          const [content, end] =
            current.type === "text"
              ? ([
                  EventType.TEXT_MESSAGE_CONTENT,
                  EventType.TEXT_MESSAGE_END,
                ] as const)
              : ([
                  EventType.REASONING_MESSAGE_CONTENT,
                  EventType.REASONING_MESSAGE_END,
                ] as const);
          for (const delta of inDeltas(text, current.size)) {
            yield { type: content, delta, messageId: id } as const;
          }
          yield { type: end, messageId: id } as const;
          break;
        }
        default:
          current satisfies never;
          panic("Unhandled step");
      }
    }
  };

  const pairs: ChatAnonRestoration[] = [];
  const initial = collectInitialRestorationPlaceholders({
    latestMessageId,
    messages,
    redactionMap: boundary.redactionMap,
  });
  const stored = new Map<string, unknown>();
  const announced: ChatAnonRestoration[] = [];
  // The answer lists the message's own names from the start; every other pair
  // has to be announced before the chunk that holds its text.
  const known = () => ({
    literals: boundary.literalPlaceholderAliases,
    pairs: [
      ...pairs.filter((pair) => initial.has(pair.placeholder)),
      ...announced,
    ],
  });
  const store = (key: string, value: unknown) => {
    stored.set(key, value);
    expect(value, key).toEqual(
      restoredByPairs({ key, names: known(), value: sent.get(key) }),
    );
  };
  const append = (key: string, delta: string) => {
    const before = stored.get(key);
    const text = `${typeof before === "string" ? before : ""}${delta}`;
    stored.set(key, text);
    const whole = restoredByPairs({
      key,
      names: known(),
      value: sent.get(key),
    });
    expect(v.parse(v.string(), whole).startsWith(text), key).toBe(true);
  };
  for await (const chunk of transformOutgoingStream({
    boundary,
    initialRestorationPlaceholders: initial,
    restorationPairs: pairs,
    source: source(),
  })) {
    if (chunk.type === EventType.TOOL_CALL_RESULT) {
      store(
        `result:${chunk.toolCallId}`,
        JSON.parse(v.parse(v.string(), chunk.content)),
      );
    } else if (chunk.type === EventType.TOOL_CALL_ARGS) {
      append(`arguments:${chunk.toolCallId}`, chunk.delta);
    } else if (chunk.type === EventType.TOOL_CALL_END) {
      const { input, output } = asTestRaw<{
        input?: unknown;
        output?: unknown;
      }>(chunk);
      if (input !== undefined) {
        store(`input:${chunk.toolCallId}`, input);
      }
      if (output !== undefined) {
        store(`output:${chunk.toolCallId}`, output);
      }
    } else if (
      chunk.type === EventType.TEXT_MESSAGE_CONTENT ||
      chunk.type === EventType.REASONING_MESSAGE_CONTENT
    ) {
      append(`text:${chunk.messageId}`, chunk.delta);
    } else if (chunk.type === EventType.CUSTOM) {
      announced.push(
        ...asTestRaw<{ pairs: ChatAnonRestoration[] }>(chunk.value).pairs,
      );
    }
  }
  return {
    announced,
    initial,
    literals: boundary.literalPlaceholderAliases,
    pairs,
    searches,
    sent,
    stored,
  };
};

type StoredRequest = Awaited<ReturnType<typeof runRequest>>;

const expectNamedRestorations = (request: StoredRequest) => {
  for (const [key, value] of request.sent) {
    // Text that was empty is stored as none.
    const stored: unknown = request.stored.get(key) ?? "";
    expect(stored, key).toEqual(
      restoredByPairs({ key, names: request, value }),
    );
  }
  // The page is told the same pairs the answer stores.
  expect(request.announced).toEqual(
    request.pairs.filter(
      ({ placeholder }) => !request.initial.has(placeholder),
    ),
  );
};

/** The addresses a later request takes from the answer as search results. */
const listedAddresses = (
  pairs: ChatAnonRestoration[],
  stored: ReadonlyMap<string, unknown>,
) =>
  storedWebSearches({
    metadata: { anonRestorations: { pairs } },
    parts: [...stored].flatMap(([key, output]) =>
      key.startsWith("result:") || key.startsWith("output:")
        ? [
            asTestRaw<ChatPart>({
              type: "tool-call",
              arguments: "{}",
              id: key,
              metadata: {
                [CHAT_TOOL_EXECUTOR_METADATA_KEY]: CHAT_TOOL_EXECUTOR.server,
              },
              name: WEB_SEARCH_TOOL_NAME,
              output: v.parse(webSearchOutputSchema, output),
              state: "complete",
            }),
          ]
        : [],
    ),
  }).flatMap(({ results }) => results.map(({ url }) => url));

/** A turn in one request, or in two where the second continues the answer the
 *  first one stored. */
const runTurn = async ({
  continued,
  history,
  message,
  steps,
}: {
  continued: readonly Step[];
  history: ChatAnonRestoration[];
  message: string;
  steps: readonly Step[];
}) => {
  const first = await runRequest({
    message,
    steps,
    threadRestorations: history,
  });
  expectNamedRestorations(first);
  if (continued.length === 0) {
    return {
      addresses: new Set(listedAddresses(first.pairs, first.stored)),
      pairs: first.pairs,
      searches: first.searches.flat(),
    };
  }
  const second = await runRequest({
    answerSoFar: JSON.stringify([...first.stored.values()]),
    message,
    steps: continued,
    threadRestorations: [...history, ...first.pairs],
  });
  expectNamedRestorations(second);
  const { conflicts, restorations } = mergeAnonRestorations(
    { pairs: first.pairs },
    { pairs: second.pairs },
  );
  expect(conflicts).toBe(0);
  return {
    addresses: new Set([
      ...listedAddresses(restorations.pairs, first.stored),
      ...listedAddresses(restorations.pairs, second.stored),
    ]),
    pairs: restorations.pairs,
    searches: [...first.searches, ...second.searches].flat(),
  };
};

describe("the restorations stored with an anonymized answer", () => {
  test("name every text put back, whenever its name first appears", async () => {
    await assertProperty(
      "name every text put back, whenever its name first appears",
      fc.asyncProperty(
        fc.record({
          continued: fc.array(step, { maxLength: 3 }),
          history: threadHistory,
          message: sourceText,
          steps: fc.array(step, { minLength: 1, maxLength: 5 }),
        }),
        async (turn) => {
          const { addresses, searches } = await runTurn(turn);
          const returned = new Set(searches);
          expect(
            [...addresses].filter((address) => !returned.has(address)),
          ).toEqual([]);
        },
      ),
    );
  });

  test("name a company first seen in a second result", async () => {
    const turn = await runTurn({
      continued: [],
      history: [],
      message: "Ask Borealis",
      steps: [
        { type: "search", titles: ["Cygnus"], urls: ["deadline"] },
        {
          type: "search",
          titles: ["Harbourline Corp."],
          urls: ["Harbourline"],
        },
      ],
    });
    expect(turn.pairs.map(({ original }) => original).toSorted()).toEqual([
      "Borealis",
      "Cygnus",
      "Harbourline Corp.",
    ]);
    expect([...turn.addresses]).toEqual(["https://searched.invalid/deadline"]);
  });

  test("list a name that holds an issued token as it was written", async () => {
    const turn = await runTurn({
      continued: [],
      history: [
        { original: "Harbourline Corp.", placeholder: "[ORGANIZATION_1]" },
      ],
      message: `Ask ${NAME_WITH_ISSUED_TOKEN}`,
      steps: [
        {
          type: "text",
          text: [{ bare: false, nth: 0 }],
          size: 9,
        },
      ],
    });
    expect(turn.pairs.map(({ original }) => original)).toEqual([
      NAME_WITH_ISSUED_TOKEN,
    ]);
  });

  test("keep a returned address that spells a literal's name bare", async () => {
    const turn = await runTurn({
      continued: [],
      history: [
        { original: "Harbourline Corp.", placeholder: "[ORGANIZATION_1]" },
      ],
      message: "Ask [ORGANIZATION_1]",
      steps: [{ type: "search", titles: [], urls: ["LITERAL_PLACEHOLDER_1"] }],
    });
    expect([...turn.addresses]).toEqual([
      "https://searched.invalid/LITERAL_PLACEHOLDER_1",
    ]);
  });
});
