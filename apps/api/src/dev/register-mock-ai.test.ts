import {
  chat,
  convertSchemaToJsonSchema,
  EventType,
  memoryStream,
  toServerSentEventsResponse,
} from "@tanstack/ai";
import { resolveDebugOption } from "@tanstack/ai/adapter-internals";
import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import { apiDateSchema } from "@stll/api-contract/api-date";
import {
  DOCX_SUGGEST_CHANGES_AUTO_APPLY_OPTIONS,
  DOCX_SUGGEST_CHANGES_OPTIONS_BY_SURFACE,
  DOCX_SUGGESTION_SURFACE,
} from "@stll/api-contract/chat-docx-suggestions";
import { MOCK_CHAT_PROMPT } from "@stll/api-contract/chat-mock-prompts";
import {
  FOLIO_AGENT_TOOL_NAMES,
  getFolioToolDefinitions,
  parseSuggestChangesInput,
} from "@stll/folio-agents";
import { locateQuote } from "@stll/legal-ast/quote-locate";
import { rejectionOf } from "@stll/property-testing/rejection";
import { createTestState } from "@stll/test-state";

import { MOCK_AI_CANCELLATION_REPLY_TAIL } from "@/api/dev/mock-ai-cancellation";
import {
  createMockTextAdapter,
  mockStructuredData,
  registerMockAI,
} from "@/api/dev/register-mock-ai";
import { env } from "@/api/env";
import { createCounterpartyCheckTools } from "@/api/handlers/chat/tools/counterparty-check-tools";
import {
  createSuggestChangesTools,
  SUGGEST_CHANGES_TOOL_NAME,
} from "@/api/handlers/chat/tools/folio-agent-tools";
import { COUNTERPARTY_CHECK_TOOL_NAME } from "@/api/handlers/chat/tools/native-chat-tool-names";
import { toSafeId } from "@/api/lib/branded-types";
import {
  buildResearchAnswersSchema,
  buildResearchUserMessage,
} from "@/api/lib/case-law/research-answers";
import { factExtractionSchema } from "@/api/lib/lists/generation/fact-extract";
import { extractionSchema as claimExtractionSchema } from "@/api/lib/lists/verification/claim-extract";
import { gradingSchema as claimGradingSchema } from "@/api/lib/lists/verification/claim-grade";
import { providerSafeJsonSchemaOptionsForTanStackProvider } from "@/api/lib/provider-safe-json-schema";
import { createTanStackTextAdapterFactory } from "@/api/lib/tanstack-ai-models";
import { toTanStackValibotSchema } from "@/api/lib/tanstack-ai-schema";
import { withTimeout } from "@/api/lib/with-timeout";
import { CHECK_COUNTERPARTY_ARGS_SCHEMA } from "@/api/mcp/matter-tools";
import { HAPPY_PATH_TIMEOUT_MS } from "@/api/tests/test-timeouts";

const testState = createTestState({ file: import.meta.path, config: env });

// Runs a Valibot schema through the exact pipeline
// `generateTanStackObjectForTask` / `streamTanStackObjectForTask`
// (apps/api/src/lib/tanstack-ai-generate.ts) apply before any adapter's
// `structuredOutput` sees `outputSchema`: Valibot -> TanStack's Standard JSON
// Schema wrapper -> provider-safe projection -> TanStack's own
// `forStructuredOutput` widening. That widening step is what
// `convertSchemaForStructuredOutput` (called by the real `chat()` engine
// immediately before invoking the adapter) applies internally; `{
// forStructuredOutput: true }` reproduces it exactly.
// The mock runs under whichever provider `resolveProvider` picks (Google by
// default), and each provider's projection encodes nullability differently:
// OpenAI keeps an `anyOf` null branch, Google lowers it to `nullable: true`.
// The guards run through both so the synthesizer is covered on the actual
// default path, not just OpenAI.
const PROVIDERS = ["openai", "google"] as const;

const structuredOutputSchemaFor = (
  schema: v.GenericSchema,
  provider: (typeof PROVIDERS)[number],
): unknown => {
  const tanStackSchema = toTanStackValibotSchema(
    schema,
    // The mock path's own purpose, not "structured-output": the synthesizer
    // reads value constraints that real structured output drops.
    providerSafeJsonSchemaOptionsForTanStackProvider(
      provider,
      "mock-structured-output",
    ),
  );
  return convertSchemaToJsonSchema(tanStackSchema, {
    forStructuredOutput: true,
  });
};

// Mirrors apps/api/src/handlers/templates/prefill.ts's `prefillOutputSchema`.
const prefillOutputSchema = v.strictObject({
  fields: v.array(
    v.strictObject({
      id: v.string(),
      value: v.nullable(v.string()),
      sourceSnippet: v.nullable(v.string()),
    }),
  ),
});

// Mirrors apps/api/src/lib/workflow/verdict-engine.ts's `tierMatchSchema`.
const tierMatchSchema = v.strictObject({
  tier: v.picklist(["compliant", "fallback", "deviation"]),
  rationale: v.pipe(v.string(), v.maxLength(1000)),
  matched: v.optional(
    v.strictObject({
      kind: v.picklist(["fallback", "redLine"]),
      rank: v.number(),
    }),
  ),
});

// Mirrors apps/api/src/handlers/playbooks/derive-ask.ts's `deriveAskSchema`.
const deriveAskSchema = v.strictObject({
  question: v.pipe(v.string(), v.maxLength(1000)),
  contentType: v.picklist(["text", "date", "int"]),
});

// A schema shape none of the curated fixtures recognize: a nested object, an
// array, an enum, and a required-nullable leaf. Nullable-required (not
// optional) mirrors real structured-output schemas — OpenAI strict output
// rejects optional properties — so this parses under both provider
// projections.
const novelSchema = v.strictObject({
  title: v.pipe(v.string(), v.maxLength(200)),
  priority: v.picklist(["low", "medium", "high"]),
  tags: v.array(v.string()),
  assignee: v.nullable(v.string()),
  metadata: v.strictObject({
    createdBy: v.string(),
    reviewed: v.boolean(),
  }),
});

// A required-nullable ISO-date leaf: the `"mock"` string primitive fails
// `v.isoDate(), API_CALENDAR_DATE_CHECK`, so only synthesizing `null` for a nullable field keeps this
// parseable. Under the Google projection the field arrives as
// `nullable: true` rather than an `anyOf` null branch.
const nullableIsoDateSchema = v.strictObject({
  when: v.nullable(apiDateSchema),
});

// A genuinely optional (not nullable) field: valid to omit, invalid as null.
// The OpenAI projection keeps enough signal (a widened `["type","null"]`
// array) to recover the optionality and omit the key.
const optionalFieldSchema = v.strictObject({
  required: v.string(),
  note: v.optional(v.string()),
});

// Mirrors apps/api/src/lib/bbox/ai-generate-b-boxes.ts's `bboxOutputSchema`
// shape: a required array that must be non-empty, plus a bounded number. The
// synthesizer derives both from the projected schema, so it produces invalid
// data the moment those constraints stop surviving the projection.
const boundedCollectionSchema = v.strictObject({
  boxes: v.pipe(
    v.array(
      v.strictObject({
        // Narrower and wider than the synthesizer's own placeholder, so both
        // the truncate and the pad path are covered.
        code: v.pipe(v.string(), v.maxLength(2)),
        label: v.pipe(v.string(), v.minLength(12)),
        page: v.pipe(v.number(), v.integer(), v.minValue(1)),
        // Fractional bounds on integer fields: satisfying the bound must not
        // break the type. The upper one is negative so it is the binding
        // constraint rather than the synthesizer's 0 default.
        rank: v.pipe(v.number(), v.integer(), v.minValue(1.5)),
        offset: v.pipe(v.number(), v.integer(), v.maxValue(-1.5)),
      }),
    ),
    v.minLength(1),
  ),
});

const genericSynthesisBattery = [
  ["real templates/prefill schema", prefillOutputSchema],
  ["novel nested/array/enum/nullable schema", novelSchema],
  ["required-nullable ISO-date schema", nullableIsoDateSchema],
  ["bounded non-empty collection schema", boundedCollectionSchema],
] as const;

describe("mockStructuredData", () => {
  // This is the class guard for the `{}` fallback bug: every schema a
  // structured-output caller might send (not just the two curated fixtures
  // below) must come back as something the caller's own `v.parse` accepts —
  // under either provider projection.
  for (const provider of PROVIDERS) {
    test.each(genericSynthesisBattery)(
      `synthesizes a value satisfying the %s (${provider})`,
      (_name, schema) => {
        const data = mockStructuredData(
          structuredOutputSchemaFor(schema, provider),
        );
        expect(() => v.parse(schema, data)).not.toThrow();
      },
    );
  }

  // A nullable field carrying a format constraint must synthesize as null, not
  // a mock string that fails the constraint (guards the Google `nullable: true`
  // path that a mock string silently broke).
  test("synthesizes a constrained nullable field as null", () => {
    const data = mockStructuredData(
      structuredOutputSchemaFor(nullableIsoDateSchema, "google"),
    );
    expect(v.parse(nullableIsoDateSchema, data)).toEqual({ when: null });
  });

  test("omits a genuinely optional field instead of inventing a value", () => {
    const data = mockStructuredData(
      structuredOutputSchemaFor(optionalFieldSchema, "openai"),
    );
    const parsed = v.parse(optionalFieldSchema, data);
    expect(parsed).not.toHaveProperty("note");
    expect(parsed.required).toBe("mock");
  });

  // The worker drops any fact whose quote is not in the block it names, so
  // the local fixture must quote the blocks of the request it answers.
  for (const provider of PROVIDERS) {
    test(`answers fact extraction with quotes of the asked blocks (${provider})`, () => {
      const blocks = new Map([
        [
          "b1",
          "On 9 March 2021 the board approved the policy. It was later circulated.",
        ],
        ["b2", "The ward manager said the policy was final."],
        ["b3", "Ok."],
        // Prose no rule recognises: proposing a fact here would cite a
        // passage that does not support it.
        ["b4", "The schedule below lists the addresses of both parties."],
      ]);
      const request = `Document blocks:\n${[...blocks]
        .map(([id, text]) => `[${id}] ${text}`)
        .join("\n")}\n\nList the facts in these blocks only: b1, b2, b3, b4`;
      const data = mockStructuredData(
        structuredOutputSchemaFor(factExtractionSchema, provider),
        [{ role: "user", content: [{ type: "text", content: request }] }],
      );
      const { facts } = v.parse(factExtractionSchema, data);
      expect(
        facts.map(({ blockId, quote, fact, occurredOn, contestedMeaning }) => ({
          blockId,
          located: locateQuote(blocks.get(blockId) ?? "", quote) !== null,
          // A fact restates the passage; it is not the passage again.
          restated: fact !== quote,
          // The date comes from the passage the fact cites, or is absent.
          occurredOn,
          held: contestedMeaning !== null,
        })),
      ).toEqual([
        {
          blockId: "b1",
          located: true,
          restated: true,
          occurredOn: "2021-03-09",
          held: false,
        },
        {
          blockId: "b2",
          located: true,
          restated: true,
          occurredOn: null,
          held: true,
        },
      ]);
    });
  }

  // A local verification run has to show every qualifier the grader can
  // give, from claims quoted out of the document it was asked about.
  for (const provider of PROVIDERS) {
    test(`answers claim extraction and grading from the request (${provider})`, () => {
      const blocks = new Map([
        [
          "b1",
          "6. I was on annual leave for the whole of August 2021. I was abroad with my family.",
        ],
        [
          "b2",
          "7. Had it been raised at board level, I would have expected to see it minuted.",
        ],
        ["b3", "8. I signed the engagement letter on 14 June 2021."],
      ]);
      const extraction = mockStructuredData(
        structuredOutputSchemaFor(claimExtractionSchema, provider),
        [
          {
            role: "user",
            content: `Document blocks:\n${[...blocks]
              .map(([id, text]) => `[${id}] ${text}`)
              .join("\n")}\n\nList the claims in these blocks only: b1, b2, b3`,
          },
        ],
      );
      const { claims } = v.parse(claimExtractionSchema, extraction);
      expect(
        claims.every(
          ({ blockId, quote }) =>
            locateQuote(blocks.get(blockId) ?? "", quote) !== null,
        ),
      ).toBe(true);

      const request = [
        "Facts:",
        '- F1: Calendar "Annual leave" blocked across 2–20 August 2021.',
        "- F2: Engagement letter signed by E. Whitfield on 14 June 2021.",
        `Claims:\n${claims
          .map(({ quote }, index) => `- C${String(index + 1)}: ${quote}`)
          .join("\n")}`,
      ].join("\n");
      const grading = mockStructuredData(
        structuredOutputSchemaFor(claimGradingSchema, provider),
        [{ role: "user", content: request }],
      );
      const { grades } = v.parse(claimGradingSchema, grading);
      expect(grades.map(({ claimId }) => claimId)).toEqual(
        claims.map((_, index) => `C${String(index + 1)}`),
      );
      expect(
        grades.flatMap(({ verdict, qualifiers }) =>
          qualifiers.map(({ kind }) => `${verdict}:${kind}`),
        ),
      ).toEqual(["tension:scope-mismatch", "nocover:record-silent"]);
      expect(
        grades.find(({ verdict }) => verdict === "supported")?.refs,
      ).toEqual([{ factId: "F2", rel: "supports" }]);
    });
  }

  // The sample statement's disclosure date is recorded twice, differently;
  // a local run withholds that claim between the two records.
  test("withholds a dated claim between two records that date its point differently", () => {
    const request = [
      "Facts:",
      "- F1: Email from E. Whitfield to Compliance disclosing the arrangement, header timestamp 10 Aug 2021.",
      "  date=2021-08-10 (day); kind=Email",
      "- F2: Compliance case-management log records the same disclosure as received on 17 Aug 2021.",
      "  date=2021-08-17 (day); kind=System log",
      "- F3: Engagement letter bearing E. Whitfield's signature, dated 14 June 2021.",
      "  date=2021-06-14 (day); kind=Document",
      "Claims:",
      "- C1: I notified compliance of the arrangement on 10 August 2021.",
      "- C2: I signed the engagement letter on 14 June 2021.",
    ].join("\n");
    const grading = mockStructuredData(
      structuredOutputSchemaFor(claimGradingSchema, "openai"),
      [{ role: "user", content: request }],
    );
    const { grades } = v.parse(claimGradingSchema, grading);
    expect(
      grades.map(({ verdict, conflict }) => ({
        verdict,
        factIds: conflict?.factIds ?? null,
        values: conflict?.values ?? null,
      })),
    ).toEqual([
      {
        verdict: "recordconflict",
        factIds: ["F1", "F2"],
        values: ["2021-08-10", "2021-08-17"],
      },
      // One record dates the signing, so nothing conflicts.
      { verdict: "supported", factIds: null, values: null },
    ]);
  });

  test("keeps the curated templates/prefill fixture", () => {
    const data = mockStructuredData(
      structuredOutputSchemaFor(prefillOutputSchema, "openai"),
    );
    const { fields } = v.parse(prefillOutputSchema, data);
    expect(fields.map(({ id }) => id)).toEqual(
      Array.from({ length: 16 }, (_, index) => `f${index + 1}`),
    );
    expect(fields.at(3)).toEqual({
      id: "f4",
      value: "Northstar Robotics, Inc.",
      sourceSnippet:
        "Northstar Robotics, Inc., a Delaware corporation with offices at 548 Market Street, San Francisco, California 94104, United States",
    });
    expect(fields.at(5)).toEqual({
      id: "f6",
      value: null,
      sourceSnippet: null,
    });
    expect(fields.at(8)).toEqual({
      id: "f9",
      value: null,
      sourceSnippet: null,
    });
  });

  test("keeps the curated playbook.verdict tier-match fixture", () => {
    const data = mockStructuredData(
      structuredOutputSchemaFor(tierMatchSchema, "openai"),
    );
    expect(v.parse(tierMatchSchema, data)).toEqual({
      tier: "deviation",
      rationale: "Mock verdict.",
    });
  });

  test("keeps the curated playbook.derive-ask fixture", () => {
    const data = mockStructuredData(
      structuredOutputSchemaFor(deriveAskSchema, "openai"),
    );
    expect(v.parse(deriveAskSchema, data)).toEqual({
      question: "What does the contract say about this issue?",
      contentType: "text",
    });
  });

  test("throws rather than silently returning an unsatisfiable schema", () => {
    expect(() =>
      mockStructuredData({
        type: "object",
        properties: { odd: {} },
        required: ["odd"],
      }),
    ).toThrow("mock AI adapter cannot synthesise structured output");
  });
});

test("each DOCX turn calls once with its own version and paragraph hash", async () => {
  const adapter = createMockTextAdapter("mock-edit");
  const calls = new Set<string>();
  for (const edit of [
    {
      content: MOCK_CHAT_PROMPT.editDocument,
      version: "fixture-version",
      hash: "abc0000000000000000000000001a2b3",
      find: "test document",
      replace: "revised agreement",
    },
    {
      content: MOCK_CHAT_PROMPT.editDocumentAgain,
      version: "revised-version",
      hash: "abc0000000000000000000000004d5e6",
      find: "revised agreement",
      replace: "final contract",
    },
  ]) {
    const block = {
      blockId: "1234ABCD",
      blockContentHash: edit.hash,
      text: `Stella E2E ${edit.find}.`,
    };
    const suggestChanges = {
      ...DOCX_SUGGEST_CHANGES_AUTO_APPLY_OPTIONS,
      documentVersion: { current: edit.version },
    };
    const tool =
      getFolioToolDefinitions({ suggestChanges }).find(
        ({ name }) => name === FOLIO_AGENT_TOOL_NAMES.suggestChanges,
      ) ?? panic("Missing suggest_changes");
    const prompt = {
      role: "user",
      content: edit.content,
    } as const;
    const run = async (answered?: string) => {
      const chunks = [];
      for await (const chunk of adapter.chatStream({
        threadId: "test-thread",
        logger: resolveDebugOption(false),
        messages:
          answered === undefined
            ? [prompt]
            : [prompt, { role: "tool", toolCallId: answered, content: "done" }],
        tools: [
          {
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
          },
        ],
        systemPrompts: [
          [
            "Editable DOCX blocks:",
            "```json",
            JSON.stringify([block]),
            "```",
          ].join("\n"),
        ],
        model: adapter.model,
      })) {
        chunks.push(chunk);
      }
      return chunks;
    };

    const chunks = await run();
    const start = chunks.find(
      (chunk) => chunk.type === EventType.TOOL_CALL_START,
    );
    const callId = start?.toolCallId ?? panic("Missing DOCX tool call");
    expect(calls.has(callId)).toBe(false);
    calls.add(callId);
    expect(start?.toolCallName).toBe(tool.name);
    const input = chunks.find(
      (chunk) => chunk.type === EventType.TOOL_CALL_ARGS,
    );
    const parsed = parseSuggestChangesInput(
      v.parse(v.pipe(v.string(), v.parseJson()), input?.delta),
      suggestChanges,
    );
    expect(parsed).toMatchObject({
      ok: true,
      read: "document",
      version: suggestChanges.documentVersion.current,
      operations: [
        {
          type: "replaceInBlock",
          blockId: block.blockId,
          find: edit.find,
          replace: edit.replace,
          precondition: { blockContentHash: block.blockContentHash },
        },
      ],
    });
    const reply = await run(callId);
    expect(
      reply.some((chunk) => chunk.type === EventType.TOOL_CALL_START),
    ).toBe(false);
  }
});

test.each([
  {
    surface: DOCX_SUGGESTION_SURFACE.templateStudio,
    heading: "Editable template blocks:",
    command: MOCK_CHAT_PROMPT.editTemplate,
  },
  {
    surface: DOCX_SUGGESTION_SURFACE.fileOverlay,
    heading: "Editable DOCX blocks:",
    command: MOCK_CHAT_PROMPT.reviewDocument,
  },
])(
  "$surface emits unpinned review operations against the supplied paragraph",
  async ({ surface, heading, command }) => {
    const adapter = createMockTextAdapter("mock-template");
    const tool = createSuggestChangesTools(surface)[SUGGEST_CHANGES_TOOL_NAME];
    const block = {
      blockId: "23AB45CD",
      blockContentHash: "abc000000000000000000000000b7c92",
      text: "Stella E2E test document.",
    };
    const inputSchema =
      convertSchemaToJsonSchema(tool.inputSchema) ??
      panic("Template review requires an input schema");
    const run = async (content: string, answered?: string) => {
      const prompt = { role: "user", content } as const;
      const chunks = [];
      for await (const chunk of adapter.chatStream({
        threadId: "test-thread",
        logger: resolveDebugOption(false),
        messages:
          answered === undefined
            ? [prompt]
            : [prompt, { role: "tool", toolCallId: answered, content: "done" }],
        tools: [
          { name: tool.name, description: tool.description, inputSchema },
        ],
        systemPrompts: [
          [heading, "```json", JSON.stringify([block]), "```"].join("\n"),
        ],
        model: adapter.model,
      })) {
        chunks.push(chunk);
      }
      return chunks;
    };
    const chunks = await run(command);
    const starts = chunks.filter(
      (chunk) => chunk.type === EventType.TOOL_CALL_START,
    );
    expect(starts).toHaveLength(1);
    const call = starts.at(0) ?? panic("Missing template tool call");
    expect(call.toolCallName).toBe(SUGGEST_CHANGES_TOOL_NAME);
    const serialized = chunks
      .flatMap((chunk) =>
        chunk.type === EventType.TOOL_CALL_ARGS &&
        chunk.toolCallId === call.toolCallId
          ? [chunk.delta]
          : [],
      )
      .join("");
    const input = v.parse(v.pipe(v.string(), v.parseJson()), serialized);
    expect(input).toEqual({
      operations: [
        ...(surface === DOCX_SUGGESTION_SURFACE.fileOverlay
          ? [
              {
                type: "replaceInBlock",
                blockId: block.blockId,
                precondition: {
                  blockContentHash: "abc000000000000000000000000b7c90",
                },
                find: "Stella",
                replace: "Customer",
                severity: "low",
                area: "Wording",
              },
            ]
          : []),
        {
          type: "replaceInBlock",
          blockId: block.blockId,
          precondition: { blockContentHash: block.blockContentHash },
          find: "test document",
          replace: "revised agreement",
          severity: "low",
          area: "Wording",
        },
      ],
    });
    expect(
      parseSuggestChangesInput(
        input,
        DOCX_SUGGEST_CHANGES_OPTIONS_BY_SURFACE[surface],
      ).ok,
    ).toBe(true);
    const continuation = await run(command, call.toolCallId);
    expect(
      continuation.some((chunk) => chunk.type === EventType.TOOL_CALL_START),
    ).toBe(false);
    expect(continuation.at(-1)).toMatchObject({
      type: EventType.RUN_FINISHED,
      finishReason: "stop",
    });
    expect(
      String(await rejectionOf(run(MOCK_CHAT_PROMPT.editDocument))),
    ).toContain("version-pinned suggest_changes");
  },
);

test("the approval fixture asks for a step the chat offers, or fails", async () => {
  const adapter = createMockTextAdapter("mock-approval");
  const tool = createCounterpartyCheckTools({
    organizationId: toSafeId<"organization">("org_1"),
    scopedDb: async () => panic("The fixture runs no step"),
  })[COUNTERPARTY_CHECK_TOOL_NAME];
  const run = async (tools: (typeof tool)[]) =>
    await Array.fromAsync(
      adapter.chatStream({
        threadId: "test-thread",
        runId: Bun.randomUUIDv7(),
        logger: resolveDebugOption(false),
        messages: [{ role: "user", content: MOCK_CHAT_PROMPT.askApproval }],
        model: adapter.model,
        tools,
      }),
    );
  const chunks = await run([tool]);
  expect(
    chunks.find(({ type }) => type === EventType.TOOL_CALL_START),
  ).toMatchObject({ toolCallName: COUNTERPARTY_CHECK_TOOL_NAME });
  const sent = chunks.find((chunk) => chunk.type === EventType.TOOL_CALL_ARGS);
  expect(
    v.safeParse(
      CHECK_COUNTERPARTY_ARGS_SCHEMA,
      JSON.parse(sent?.delta ?? panic("Missing arguments")),
    ).success,
  ).toBe(true);
  expect(await rejectionOf(run([]))).toMatchObject({
    message: expect.stringContaining(COUNTERPARTY_CHECK_TOOL_NAME),
  });
});

test("the matter fixture asks two distinct questions and then stops", async () => {
  const adapter = createMockTextAdapter("mock-questions");
  const prompt = {
    role: "user",
    content: MOCK_CHAT_PROMPT.twoQuestions,
  } as const;
  const run = async (...answered: string[]) => {
    const chunks = [];
    for await (const chunk of adapter.chatStream({
      threadId: "test-thread",
      runId: Bun.randomUUIDv7(),
      logger: resolveDebugOption(false),
      messages: [
        prompt,
        ...answered.map((toolCallId) => ({
          role: "tool" as const,
          toolCallId,
          content: "answer",
        })),
      ],
      model: adapter.model,
    })) {
      chunks.push(chunk);
    }
    return chunks;
  };
  const first = await run();
  expect(first).toContainEqual(
    expect.objectContaining({
      type: EventType.TEXT_MESSAGE_CONTENT,
      delta: expect.stringContaining("#stella-workspace-ref=mat_1"),
    }),
  );
  const firstCall = first.find(
    (chunk) => chunk.type === EventType.TOOL_CALL_START,
  );
  const firstId = firstCall?.toolCallId ?? panic("Missing first question");
  const second = await run(firstId);
  const secondCall = second.find(
    (chunk) => chunk.type === EventType.TOOL_CALL_START,
  );
  const secondId =
    secondCall?.toolCallId ?? panic("Missing follow-up question");
  expect(secondId).not.toBe(firstId);
  expect(second).toContainEqual(
    expect.objectContaining({
      type: EventType.TOOL_CALL_ARGS,
      delta: expect.stringContaining("Which law?"),
    }),
  );
  // The thread names a call again when an earlier one had its id.
  for (const answeredAs of [secondId, `${secondId}_2`]) {
    expect((await run(firstId, answeredAs)).at(-1)).toMatchObject({
      type: EventType.RUN_FINISHED,
      finishReason: "stop",
    });
  }
  const askedAnew = (await run(firstId)).find(
    (chunk) => chunk.type === EventType.TOOL_CALL_START,
  );
  expect(askedAnew?.toolCallId ?? panic("Missing new question")).not.toBe(
    secondId,
  );
});

test("the real SDK stops the cancellation fixture through its adapter signal", async () => {
  const run = new AbortController();
  const firstDelta = Promise.withResolvers<undefined>();
  const deltas: string[] = [];
  const stream = chat({
    threadId: "test-thread",
    adapter: createMockTextAdapter("mock-cancellation"),
    messages: [{ role: "user", content: MOCK_CHAT_PROMPT.cancel }],
    abortController: run,
  });
  const consume = async () => {
    for await (const chunk of stream) {
      if (chunk.type === EventType.TEXT_MESSAGE_CONTENT) {
        deltas.push(chunk.delta);
        firstDelta.resolve(undefined);
      }
    }
  };
  const failure = rejectionOf(consume());
  await firstDelta.promise;
  const reason = new DOMException("Stopped", "AbortError");
  run.abort(reason);
  expect(await failure).toBe(reason);
  expect(deltas).toEqual(["This mock reply streams back"]);
});

// TEXT_MESSAGE_START and 31 text deltas fill the SDK's default batch of 32.
const FIRST_BATCH_TEXT_DELTAS = 31;

for (const marker of [MOCK_CHAT_PROMPT.cancel, MOCK_CHAT_PROMPT.continuous]) {
  test(`the registered ${marker} fixture delivers durable batches and survives repeated rejoins`, async () => {
    testState.setConfig("USE_MOCK_AI", "force");
    registerMockAI();
    const adapter = createTanStackTextAdapterFactory({
      provider: "google",
      dataClass: "customer",
      managedAIResidency: "eu",
    })("gemini-2.5-flash");
    const run = new AbortController();
    const stream = chat({
      threadId: "test-thread",
      adapter,
      abortController: run,
      systemPrompts: ["Answer questions about the supplied documents."],
      messages: [
        { role: "user", content: "Summarize the notice provisions" },
        { role: "assistant", content: "The notice period is thirty days." },
        {
          role: "user",
          content: [{ type: "text", content: marker }],
        },
      ],
    });
    const runId = Bun.randomUUIDv7();
    const durability = memoryStream({ runId });
    const response = toServerSentEventsResponse(stream, {
      abortController: run,
      durability: { adapter: durability },
    });
    let reader = (
      response.body ?? panic("SSE response requires a body")
    ).getReader();
    const readBatch = async () =>
      await withTimeout(
        async () => {
          const decoder = new TextDecoder();
          let text = "";
          while (
            (text.match(/"type":"TEXT_MESSAGE_CONTENT"/gu)?.length ?? 0) <
            FIRST_BATCH_TEXT_DELTAS
          ) {
            const { done, value } = await reader.read();
            if (done) {
              panic("SSE ended before a live answer batch was delivered");
            }
            text += decoder.decode(value, { stream: true });
          }
          return text;
        },
        {
          label: "registered live answer batch delivery",
          timeoutMs: HAPPY_PATH_TIMEOUT_MS,
        },
      );
    try {
      const received = await readBatch();
      expect(received).not.toContain('"type":"RUN_ERROR"');
      expect(run.signal.aborted).toBe(false);
      const persisted = await durability.snapshot();
      expect(
        persisted.filter(
          ({ chunk }) => chunk.type === EventType.TEXT_MESSAGE_CONTENT,
        ).length,
      ).toBeGreaterThanOrEqual(FIRST_BATCH_TEXT_DELTAS);
      expect(
        persisted.some(
          ({ chunk }) =>
            chunk.type === EventType.RUN_FINISHED ||
            chunk.type === EventType.RUN_ERROR,
        ),
      ).toBe(false);
      if (marker === MOCK_CHAT_PROMPT.cancel) {
        expect(
          persisted
            .flatMap(({ chunk }) =>
              chunk.type === EventType.TEXT_MESSAGE_CONTENT
                ? [chunk.delta]
                : [],
            )
            .join(""),
        ).toBe(
          `This mock reply streams back${MOCK_AI_CANCELLATION_REPLY_TAIL}`,
        );
      }
      // Reload detaches only the viewer. Replay the same bytes and offsets twice
      // without invoking the provider again or ending the run.
      for (let reload = 0; reload < 2; reload += 1) {
        await reader.cancel();
        expect(run.signal.aborted).toBe(false);
        const replay = toServerSentEventsResponse((async function* () {})(), {
          durability: { adapter: memoryStream({ runId, offset: "-1" }) },
          abortController: new AbortController(),
        });
        reader = (
          replay.body ?? panic("Replay requires an SSE body")
        ).getReader();
        expect(await readBatch()).toBe(received);
        expect(run.signal.aborted).toBe(false);
      }
      if (marker === MOCK_CHAT_PROMPT.continuous) {
        // Drain beyond one whole reply: a finite paced fixture must fail here,
        // even if both rejoins happened before its terminal event.
        await readBatch();
        await readBatch();
      }
      run.abort(new DOMException("Stopped", "AbortError"));
      await withTimeout(
        async () => {
          while (!(await reader.read()).done) {
            // The replay viewer drains the producer's cancellation terminal.
          }
        },
        {
          label: "registered live stream cancellation",
          timeoutMs: HAPPY_PATH_TIMEOUT_MS,
        },
      );
      expect(
        (await durability.snapshot()).filter(
          ({ chunk }) => chunk.type === EventType.RUN_ERROR,
        ),
      ).toHaveLength(1);
    } finally {
      run.abort(new DOMException("Stopped", "AbortError"));
      await reader.cancel();
    }
  });
}

describe("case-law research answers mock", () => {
  for (const provider of PROVIDERS) {
    test(`returns a grounded text answer for research columns (${provider})`, () => {
      const questions = [
        {
          columnId: "col-notice",
          question: "When does the notice period start?",
          content: { version: 1 as const, type: "text" as const },
        },
      ];
      const schema = buildResearchAnswersSchema(questions);
      const prompt = buildResearchUserMessage({
        decision: {
          caseNumber: "DEMO 21 Cdo 901/2025",
          court: "Nejvyšší soud",
          country: "CZE",
          decisionType: "rozsudek",
          language: "cs",
        },
        passages: [
          {
            anchorId: "p7",
            excerpt:
              "Výpovědní doba začíná dnem doručení výpovědi druhé smluvní straně.",
          },
        ],
        questions,
        retrieved: false,
      });

      const raw = mockStructuredData(
        structuredOutputSchemaFor(schema, provider),
        [{ role: "user", content: prompt }],
      );
      const parsed = v.parse(schema, raw);
      expect(parsed["col-notice"]).toEqual({
        answer:
          "Výpovědní doba začíná dnem doručení výpovědi druhé smluvní straně.",
        rationale: "Mock answer grounded in the decision text.",
        anchorIds: ["p7"],
      });
    });
  }
});
