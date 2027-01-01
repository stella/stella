import { toolDefinition } from "@tanstack/ai";
import type { AnyTextAdapter } from "@tanstack/ai";
import { panic, Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { createPipelineContext } from "@stll/anonymize";
import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import { AI_ERROR_KINDS } from "@stll/api-contract";
import { rejectionOf } from "@stll/property-testing/rejection";

import type { SafeDb } from "@/api/db/safe-db";
import { chatThreads, usageEvents } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import {
  EMPTY_CHAT_HISTORY_SNAPSHOT,
  readThreadPlaceholders,
} from "@/api/handlers/chat/history-window";
import {
  createChatThirdPartyBoundary,
  deanonymizeFromBoundary,
} from "@/api/handlers/chat/third-party-boundary";
import type { ChatThirdPartyBoundary } from "@/api/handlers/chat/third-party-boundary";
import { toTanStackToolSchema } from "@/api/handlers/chat/tools/tanstack-tool-schema";
import {
  applyChatToolPolicy,
  CHAT_TOOL_POLICY_KIND,
} from "@/api/handlers/chat/tools/tool-policy";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import { SERVER_ANALYTICS_EVENTS } from "@/api/lib/analytics/server-analytics";
import { toSafeId } from "@/api/lib/branded-types";
import { EARLIER_READING_NOTE } from "@/api/lib/chat/document-reading-projection";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  admitModelDispatch,
  type ModelDispatchAdmission,
} from "@/api/lib/rate-limit/model-dispatch-admission";
import { resolveTanStackTextModel } from "@/api/lib/tanstack-ai-generate";
import type { ResolvedTanStackTextModel } from "@/api/lib/tanstack-ai-models";
import { usageUnitsFromTokens } from "@/api/lib/usage/unit-model";
import { anonymizeTextFieldsWithDependencies } from "@/api/mcp/anonymization-core";
import { AnonymizedFieldBoundaryError } from "@/api/mcp/field-markers";
import {
  createRewritingAnonymizeDependencies,
  replaceFirstFieldDelimiterToken,
} from "@/api/tests/helpers/anonymize-pipeline-fakes";
import { createScriptedTextAdapter } from "@/api/tests/helpers/chat-round-trip";
import type { ScriptedTurn } from "@/api/tests/helpers/chat-round-trip";
import { MARKED_DOCX_TEXT } from "@/api/tests/helpers/marked-docx-text";
import {
  testModelAdmission,
  testOrganizationStateDb,
} from "@/api/tests/helpers/model-dispatch-admission";
import { installRecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";
import { savedReading } from "@/api/tests/helpers/saved-document-reading";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import {
  runSubagent,
  SUBAGENT_STEP_ALLOWANCE,
  subagentRunErrorMessage,
} from "./subagent-runner";
import type {
  RunSubagentDependencies,
  RunSubagentOptions,
  SubagentStepAllowance,
} from "./subagent-runner";

// Drives `runSubagent` through the real `chat()` loop with a scripted provider,
// so every step boundary (one RUN_FINISHED per provider iteration) and every
// terminal reason is the SDK's own emission, and usage metering writes to the
// fixture database.

const orgAIConfig = {
  providers: [{ provider: "openai", apiKey: "test-api-key" }],
  overrideModels: {
    chat: { provider: "openai", modelId: "gpt-5.4-mini" },
    fast: { provider: "openai", modelId: "gpt-5.4-mini" },
    pdf: { provider: "openai", modelId: "gpt-5.4" },
    reasoning: { provider: "openai", modelId: "gpt-5.4" },
  },
  decision: null,
} satisfies OrgAIConfig;

const LOOKUP_STEP_USAGE = {
  completionTokens: 5,
  promptTokens: 100,
  totalTokens: 105,
};
const ANSWER_STEP_USAGE = {
  completionTokens: 40,
  promptTokens: 130,
  totalTokens: 170,
};

let ids: TestIds;
let safeDb: SafeDb;
let testDb: TestDatabase;

beforeAll(async () => {
  const fixture = await getRlsFixture();
  ids = fixture.ids;
  testDb = fixture.testDb;
  safeDb = toSafeDbMock(
    driverScopedDb(
      createScopedDb(fixture.testDb, [ids.wsA1], ids.orgA, ids.userA1),
    ),
  );
});

afterAll(async () => {
  await releaseRlsFixture();
});

type RunScriptedSubagentOverrides = Partial<
  Pick<
    RunSubagentOptions,
    | "messages"
    | "modelId"
    | "nextStepAllowance"
    | "systemSafe"
    | "systemUntrusted"
    | "thirdPartyBoundary"
  >
> & {
  traceId?: string | undefined;
  /** Wraps the scripted transport, e.g. to record what the provider receives. */
  wrapAdapter?: ((adapter: AnyTextAdapter) => AnyTextAdapter) | undefined;
  admission?: ModelDispatchAdmission | undefined;
  /** Resolves the run's model in place of the real resolver. */
  resolveModel?: RunSubagentDependencies["resolveModel"] | undefined;
};

const runScriptedSubagent = async (
  turns: readonly ScriptedTurn[],
  overrides: RunScriptedSubagentOverrides = {},
) => {
  const lookups: string[] = [];
  const lookupTool = applyChatToolPolicy(
    toolDefinition({
      name: "lookup",
      description: "Look up a clause",
      inputSchema: toTanStackToolSchema(v.object({ query: v.string() })),
    }).server(async ({ query }) => {
      lookups.push(query);
      return await Promise.resolve({ clause: "Termination for convenience" });
    }),
    CHAT_TOOL_POLICY_KIND.internal,
  );
  const scriptedAdapter = createScriptedTextAdapter(turns);
  const adapter = overrides.wrapAdapter
    ? overrides.wrapAdapter(scriptedAdapter)
    : scriptedAdapter;
  const result = await runSubagent(
    {
      abortSignal: new AbortController().signal,
      delegationDepth: 1,
      maxSteps: 4,
      messages: overrides.messages ?? [
        {
          id: "subagent-task",
          parts: [{ content: "Find the termination clause", type: "text" }],
          role: "user",
        },
      ],
      metering: {
        feature: "subagent",
        safeDb,
        serviceTier: "standard",
        sessionId: Bun.randomUUIDv7(),
        traceId: overrides.traceId ?? Bun.randomUUIDv7(),
        userId: ids.userA1,
        workspaceId: ids.wsA1,
      },
      modelId: overrides.modelId,
      nextStepAllowance: overrides.nextStepAllowance,
      organizationId: ids.orgA,
      admission: overrides.admission ?? testModelAdmission(ids.orgA),
      orgAIConfig,
      managedAIResidency: "eu" as const,
      task: "short-text",
      systemSafe: overrides.systemSafe ?? "Answer briefly.",
      systemUntrusted: overrides.systemUntrusted ?? "",
      tenantWorkspaceIds: [ids.wsA1],
      thirdPartyBoundary: overrides.thirdPartyBoundary ?? { type: "raw" },
      tools: { lookup: lookupTool },
    },
    {
      // The resolved model stays real; only its transport is scripted.
      resolveModel:
        overrides.resolveModel ??
        (async (options) =>
          asTestRaw<ResolvedTanStackTextModel>({
            ...(await resolveTanStackTextModel(options)),
            adapter,
          })),
    },
  );
  return { lookups, result };
};

const lookupStep = {
  arguments: JSON.stringify({ query: "termination" }),
  toolName: "lookup",
  type: "tool-call",
  usage: LOOKUP_STEP_USAGE,
} as const satisfies ScriptedTurn;

describe("a continued subagent run with an earlier reading", () => {
  test("sends the note, and its transcript keeps the answer", async () => {
    const sent: unknown[] = [];

    const { result } = await runScriptedSubagent(
      [{ finishReason: "stop", text: "done", type: "text" }],
      {
        messages: [
          {
            id: "task",
            parts: [{ content: "Read the contract", type: "text" }],
            role: "user",
          },
          {
            id: "answer",
            parts: savedReading({ id: "read", text: MARKED_DOCX_TEXT.stored }),
            role: "assistant",
          },
          {
            id: "next",
            parts: [{ content: "What is the fee?", type: "text" }],
            role: "user",
          },
        ],
        wrapAdapter: (adapter) => ({
          ...adapter,
          chatStream: (options) => {
            sent.push(options.messages);
            return adapter.chatStream(options);
          },
        }),
      },
    );

    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent)).toContain(EARLIER_READING_NOTE.note);
    expect(JSON.stringify(sent)).not.toContain("gross-up");
    expect(result.outcome).toBe("completed");
    expect(JSON.stringify(result)).toContain("gross-up");
  });
});

describe("a subagent run under an anonymizing boundary", () => {
  // The safe half carries server constants such as the code-mode catalog's
  // function signatures; anonymizing it would brief the subagent with names
  // no tool answers to. Only the parent model's own text crosses the boundary.
  test("sends the safe half verbatim and anonymizes only the untrusted half", async () => {
    const systemSafe =
      "declare function external_lookup(query: string): Jan Novak;";
    const systemUntrusted = "Return output matching: Jan Novak";
    const boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }> = {
      anonymizationScopeId: "workspace-A",
      anonymizeFields: async ({ fields }) =>
        Result.ok({
          entityCount: fields.filter((field) => field.includes("Jan Novak"))
            .length,
          fields: fields.map((field) =>
            field.replaceAll("Jan Novak", "[PERSON_1]"),
          ),
          redactionMap: new Map([["[PERSON_1]", "Jan Novak"]]),
        }),
      excludedCanonicals: Promise.resolve([]),
      gazetteerEntries: Promise.resolve([]),
      literalPlaceholderAliases: new Map<string, string>(),
      keeping: { type: "request" },
      historicalRedactionMap: new Map<string, string>(),
      organizationId: ids.orgA,
      pipelineContext: createPipelineContext(),
      placeholderOffsets: new Map<string, number>(),
      redactionMap: new Map<string, string>(),
      sourcePlaceholders: new Set<string>(),
      type: "anonymized",
    };
    const receivedSystemPrompts: unknown[] = [];

    const { result } = await runScriptedSubagent(
      [{ finishReason: "stop", text: "done", type: "text" }],
      {
        systemSafe,
        systemUntrusted,
        thirdPartyBoundary: boundary,
        wrapAdapter: (adapter) => ({
          ...adapter,
          chatStream: (options) => {
            receivedSystemPrompts.push(options.systemPrompts);
            return adapter.chatStream(options);
          },
        }),
      },
    );

    expect(result.outcome).toBe("completed");
    expect(receivedSystemPrompts).toEqual([
      [`${systemSafe}\n\nReturn output matching: [PERSON_1]`],
    ]);
  });
});

describe("a subagent run in a thread that named a value before", () => {
  test("sends the value under its placeholder in the brief and in tool results", async () => {
    const boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }> = {
      anonymizationScopeId: "workspace-A",
      // Recognises nothing: the thread's earlier mapping is all there is.
      anonymizeFields: async ({ fields }) =>
        await Promise.resolve(
          Result.ok({ entityCount: 0, fields, redactionMap: new Map() }),
        ),
      excludedCanonicals: Promise.resolve([]),
      gazetteerEntries: Promise.resolve([]),
      literalPlaceholderAliases: new Map<string, string>(),
      keeping: { type: "request" },
      historicalRedactionMap: new Map([
        ["[PERSON_1]", "Tomáš Vrbický"],
        ["[CUSTOM_1]", "Termination for convenience"],
      ]),
      organizationId: ids.orgA,
      pipelineContext: createPipelineContext(),
      placeholderOffsets: new Map<string, number>(),
      redactionMap: new Map<string, string>(),
      sourcePlaceholders: new Set<string>(),
      type: "anonymized",
    };
    const sent: string[] = [];

    const { result } = await runScriptedSubagent(
      [lookupStep, { finishReason: "stop", text: "done", type: "text" }],
      {
        systemUntrusted: "Write to Tomáš Vrbický",
        thirdPartyBoundary: boundary,
        wrapAdapter: (adapter) => ({
          ...adapter,
          chatStream: (options) => {
            sent.push(
              JSON.stringify([options.systemPrompts, options.messages]),
            );
            return adapter.chatStream(options);
          },
        }),
      },
    );

    expect(result.outcome).toBe("completed");
    expect(sent).toHaveLength(2);
    for (const request of sent) {
      expect(request).toContain("Write to [PERSON_1]");
      expect(request).not.toContain("Tomáš Vrbický");
      expect(request).not.toContain("Termination for convenience");
    }
    expect(sent.at(1)).toContain("[CUSTOM_1]");
  });
});

describe("a value only a subagent met", () => {
  test("stays known to the thread's later runs", async () => {
    const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
    await testDb.insert(chatThreads).values({
      id: threadId,
      organizationId: ids.orgA,
      title: "Subagent placeholders",
      userId: ids.userA1,
    });
    const clause = "Termination for convenience";
    /** A run of a later request, whose detector recognises `values`. */
    const runInNextRequest = async (values: readonly string[]) => {
      const { listed, stored } = Result.unwrap(
        await readThreadPlaceholders({
          history: { messages: [], snapshot: EMPTY_CHAT_HISTORY_SNAPSHOT },
          safeDb,
          threadId,
        }),
      );
      const sent: string[] = [];
      const { result } = await runScriptedSubagent(
        [lookupStep, { finishReason: "stop", text: "done", type: "text" }],
        {
          thirdPartyBoundary: createChatThirdPartyBoundary({
            anonymizationScopeId: threadId,
            anonymizeFields: async ({ fields }) => {
              const found = values.filter((value) =>
                fields.some((field) => field.includes(value)),
              );
              return await Promise.resolve(
                Result.ok({
                  entityCount: found.length,
                  fields: fields.map((field) => {
                    let text = field;
                    for (const [index, value] of found.entries()) {
                      text = text.replaceAll(
                        value,
                        () => `[CUSTOM_${index + 1}]`,
                      );
                    }
                    return text;
                  }),
                  redactionMap: new Map(
                    found.map((value, index) => [
                      `[CUSTOM_${index + 1}]`,
                      value,
                    ]),
                  ),
                }),
              );
            },
            organizationId: ids.orgA,
            placeholderStore: { type: "thread", safeDb, stored, threadId },
            scopedDb: driverScopedDb(
              createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
            ),
            sendMode: CHAT_SEND_MODE.anonymized,
            threadRestorations: listed,
          }),
          wrapAdapter: (adapter) => ({
            ...adapter,
            chatStream: (options) => {
              sent.push(JSON.stringify(options.messages));
              return adapter.chatStream(options);
            },
          }),
        },
      );
      expect(result.outcome).toBe("completed");
      return sent.join("\n");
    };

    try {
      for (const recognised of [[clause], []]) {
        // db-await-in-loop: the second request starts after the first.
        const sent = await runInNextRequest(recognised);
        expect(sent).toContain("[CUSTOM_1]");
        expect(sent).not.toContain(clause);
      }
    } finally {
      await testDb.delete(chatThreads).where(eq(chatThreads.id, threadId));
    }
  });
});

describe("a subagent run whose anonymization output lost its field structure", () => {
  test("fails before any provider request", async () => {
    const dependencies = createRewritingAnonymizeDependencies((text) =>
      replaceFirstFieldDelimiterToken(text, "[ORGANIZATION_1]"),
    );
    const boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }> = {
      anonymizationScopeId: "workspace-A",
      anonymizeFields: async (input) =>
        await anonymizeTextFieldsWithDependencies({ ...input, dependencies }),
      excludedCanonicals: Promise.resolve([]),
      gazetteerEntries: Promise.resolve([]),
      literalPlaceholderAliases: new Map<string, string>(),
      keeping: { type: "request" },
      historicalRedactionMap: new Map<string, string>(),
      organizationId: ids.orgA,
      pipelineContext: createPipelineContext(),
      placeholderOffsets: new Map<string, number>(),
      redactionMap: new Map<string, string>(),
      sourcePlaceholders: new Set<string>(),
      type: "anonymized",
    };
    let providerRequests = 0;

    const run = runScriptedSubagent(
      [{ finishReason: "stop", text: "done", type: "text" }],
      {
        systemUntrusted: "Return output matching: Jan Novak",
        thirdPartyBoundary: boundary,
        wrapAdapter: (adapter) => ({
          ...adapter,
          chatStream: (options) => {
            providerRequests += 1;
            return adapter.chatStream(options);
          },
        }),
      },
    );

    const failure = await rejectionOf(run);
    expect(failure).toBeInstanceOf(HandlerError);
    if (!(failure instanceof HandlerError)) {
      return;
    }
    expect(failure.status).toBe(500);
    expect(failure.cause).toBeInstanceOf(AnonymizedFieldBoundaryError);
    expect(providerRequests).toBe(0);
  });
});

describe("a subagent request through the real anonymizer", () => {
  // A short deny-list name and an identifier-like run of letters and digits
  // sit at the edges of a field. The request must still be built, with every
  // field intact.
  test("is built with every field restorable when identifiers sit at field edges", async () => {
    const gazetteerEntry = (canonical: string) => ({
      canonical,
      createdAt: 0,
      id: `entry-${canonical}`,
      label: "organization",
      source: "manual" as const,
      variants: [],
      workspaceId: "workspace-A",
    });
    const boundary: Extract<ChatThirdPartyBoundary, { type: "anonymized" }> = {
      anonymizationScopeId: "workspace-A",
      excludedCanonicals: Promise.resolve([]),
      gazetteerEntries: Promise.resolve([
        gazetteerEntry("Acme"),
        gazetteerEntry("Acme A"),
      ]),
      literalPlaceholderAliases: new Map<string, string>(),
      keeping: { type: "request" },
      historicalRedactionMap: new Map<string, string>(),
      organizationId: ids.orgA,
      pipelineContext: createPipelineContext(),
      placeholderOffsets: new Map<string, number>(),
      redactionMap: new Map<string, string>(),
      sourcePlaceholders: new Set<string>(),
      type: "anonymized",
    };
    const systemSafe = "Answer briefly.";
    const systemUntrusted =
      "Acme A asks for the clause text for matter 9b57-eacfeca0f10b";
    const sent: { messages: string; systemPrompts: string }[] = [];

    const { result } = await runScriptedSubagent(
      [{ finishReason: "stop", text: "done", type: "text" }],
      {
        systemSafe,
        systemUntrusted,
        thirdPartyBoundary: boundary,
        wrapAdapter: (adapter) => ({
          ...adapter,
          chatStream: (options) => {
            sent.push({
              messages: JSON.stringify(options.messages),
              systemPrompts: JSON.stringify(options.systemPrompts),
            });
            return adapter.chatStream(options);
          },
        }),
      },
    );

    expect(result.outcome).toBe("completed");
    expect(sent).toHaveLength(1);
    const [request] = sent;
    // The fixture must reach the recognizers, or restoring would be trivial.
    expect(boundary.redactionMap.size).toBeGreaterThan(0);
    expect(
      deanonymizeFromBoundary({ boundary, text: request?.systemPrompts ?? "" }),
    ).toBe(JSON.stringify([`${systemSafe}\n\n${systemUntrusted}`]));
    expect(
      deanonymizeFromBoundary({ boundary, text: request?.messages ?? "" }),
    ).toContain("Find the termination clause");
  });
});

describe("a subagent run across several model steps", () => {
  test("reports the usage of every step, not only the last", async () => {
    const { lookups, result } = await runScriptedSubagent([
      lookupStep,
      {
        finishReason: "stop",
        text: "Clause 12 allows termination for convenience.",
        type: "text",
        usage: ANSWER_STEP_USAGE,
      },
    ]);

    // The fixture must span two provider steps, or a last-step-only reading
    // would pass the usage assertion below.
    expect(lookups).toEqual(["termination"]);
    expect(result).toMatchObject({
      outcome: "completed",
      text: "Clause 12 allows termination for convenience.",
      usage: {
        completionTokens: 45,
        promptTokens: 230,
        totalTokens: 275,
      },
    });
  });
});

describe("a subagent run whose model fails to resolve", () => {
  // The run's request opens before its model resolves: the failure ends it
  // once, outside any run, before any provider request.
  test("ends the run's request failed once", async () => {
    const recording = installRecordingAnalytics();
    try {
      const unavailable = new Error("No subagent model is available");
      const run = runScriptedSubagent([], {
        resolveModel: async () => await Promise.reject(unavailable),
      });

      expect(await rejectionOf(run)).toBe(unavailable);
      expect(
        recording.events.flatMap((event) =>
          event.event === SERVER_ANALYTICS_EVENTS.aiGenerationFailed
            ? [event.properties.failure_origin]
            : [],
        ),
      ).toEqual(["outside_run"]);
    } finally {
      recording.restore();
    }
  });
});

describe("a subagent run on a model its parent chose", () => {
  test("meters usage at the chosen model's rate, not the task default's", async () => {
    const traceId = Bun.randomUUIDv7();
    const { result } = await runScriptedSubagent(
      [
        {
          finishReason: "stop",
          text: "Clause 12 allows termination for convenience.",
          type: "text",
          usage: ANSWER_STEP_USAGE,
        },
      ],
      { modelId: "gpt-5.4", traceId },
    );
    expect(result).toMatchObject({ outcome: "completed" });

    const ratedMicroUnits = (modelId: string) =>
      usageUnitsFromTokens({
        actionType: "subagent",
        isByok: true,
        modelId,
        outputTokens: ANSWER_STEP_USAGE.completionTokens,
        serviceTier: "standard",
        uncachedInputTokens: ANSWER_STEP_USAGE.promptTokens,
      }).rawUsageMicroUnits;
    // short-text resolves to the org's fast override; the two rates must
    // differ, or the row below cannot tell which model it was priced at.
    expect(ratedMicroUnits("gpt-5.4")).not.toBe(
      ratedMicroUnits(orgAIConfig.overrideModels.fast.modelId),
    );

    const rows = await testDb
      .select({ rawUsageMicroUnits: usageEvents.rawUsageMicroUnits })
      .from(usageEvents)
      .where(eq(usageEvents.traceId, traceId));
    expect(rows).toEqual([{ rawUsageMicroUnits: ratedMicroUnits("gpt-5.4") }]);
  });
});

describe("a subagent run on its parent's admitted action", () => {
  test("stops when the admitted action's lease is lost", async () => {
    const lease = new AbortController();
    const reached = Promise.withResolvers<AbortSignal>();
    const run = admitModelDispatch({
      organizationId: ids.orgA,
      userId: ids.userA1,
      actionKind: "chat.send",
      organizationStateDb: testOrganizationStateDb,
      signal: lease.signal,
      run: async (admission) =>
        await runScriptedSubagent(
          [{ finishReason: "stop", text: "never sent", type: "text" }],
          {
            admission,
            wrapAdapter: (adapter) => ({
              ...adapter,
              async *chatStream(options) {
                const signal = options.request?.signal;
                if (!signal) {
                  throw new Error(
                    "Expected the engine to pass an abort signal.",
                  );
                }
                reached.resolve(signal);
                const aborted = Promise.withResolvers<never>();
                signal.addEventListener(
                  "abort",
                  () => aborted.reject(signal.reason),
                  { once: true },
                );
                await aborted.promise;
                yield* adapter.chatStream(options);
              },
            }),
          },
        ),
    });

    const providerSignal = await reached.promise;
    expect(providerSignal.aborted).toBe(false);
    lease.abort();

    expect(await rejectionOf(run)).toMatchObject({ name: "AbortError" });
    expect(providerSignal.aborted).toBe(true);
  });
});

describe("a subagent run that ends without a complete answer", () => {
  test("reports a provider error as a failure, keeping the usage spent before it", async () => {
    const { result } = await runScriptedSubagent([
      lookupStep,
      { code: "overloaded", message: "Provider overloaded", type: "error" },
    ]);

    expect(result).toMatchObject({
      outcome: "failed",
      reason: "run-error",
      usage: LOOKUP_STEP_USAGE,
    });
  });

  test("names a provider error by its kind, never by the provider's text", async () => {
    const sentinel = "SENTINEL_SUBAGENT_PROVIDER_TEXT";
    const { result } = await runScriptedSubagent([
      lookupStep,
      {
        code: `${sentinel}_code`,
        message: JSON.stringify({ error: { message: sentinel, code: 503 } }),
        type: "error",
      },
    ]);

    expect(result).toMatchObject({ outcome: "failed", reason: "run-error" });
    expect(JSON.stringify(result)).not.toContain(sentinel);
    expect(
      AI_ERROR_KINDS.map((kind) => subagentRunErrorMessage(kind)),
    ).toContain(result.outcome === "failed" ? result.message : "");
  });

  test("adds the usage a failed step reported to the steps before it", async () => {
    const { result } = await runScriptedSubagent([
      lookupStep,
      {
        code: "incomplete-stream",
        message: "The provider stream ended with an error.",
        type: "error",
        usage: ANSWER_STEP_USAGE,
      },
    ]);

    expect(result).toMatchObject({
      outcome: "failed",
      reason: "run-error",
      usage: { completionTokens: 45, promptTokens: 230, totalTokens: 275 },
    });
  });

  test("reports an answer cut at the length limit as truncated, not as a result", async () => {
    const { result } = await runScriptedSubagent([
      lookupStep,
      {
        finishReason: "length",
        text: "Clause 12 allows termi",
        type: "text",
        usage: ANSWER_STEP_USAGE,
      },
    ]);

    expect(result).toMatchObject({
      outcome: "failed",
      reason: "length",
      usage: { completionTokens: 45, promptTokens: 230, totalTokens: 275 },
    });
  });

  test("reports a content-filtered answer as filtered, not as a result", async () => {
    const { result } = await runScriptedSubagent([
      { finishReason: "content_filter", text: "", type: "text" },
    ]);

    expect(result).toMatchObject({
      outcome: "failed",
      reason: "content_filter",
    });
  });

  test("reports a run that used every step on tool calls as out of steps", async () => {
    const { lookups, result } = await runScriptedSubagent([
      lookupStep,
      lookupStep,
      lookupStep,
      lookupStep,
    ]);

    expect(lookups).toHaveLength(4);
    expect(result).toMatchObject({
      outcome: "failed",
      reason: "tool_calls",
    });
  });
});

describe("a subagent run whose usage balance runs out", () => {
  const answerStep = {
    finishReason: "stop",
    text: "Clause 12 allows termination for convenience.",
    type: "text",
    usage: ANSWER_STEP_USAGE,
  } as const satisfies ScriptedTurn;

  test("ends before the step the balance no longer covers", async () => {
    const asked: SubagentStepAllowance[] = [];
    const answers = [
      SUBAGENT_STEP_ALLOWANCE.allowed,
      SUBAGENT_STEP_ALLOWANCE.usageExhausted,
    ];
    const { lookups, result } = await runScriptedSubagent(
      [lookupStep, lookupStep, lookupStep, answerStep],
      {
        nextStepAllowance: () => {
          const next = answers.at(asked.length) ?? panic("Asked too often");
          asked.push(next);
          return next;
        },
      },
    );

    expect(asked).toEqual(["allowed", "usage_exhausted"]);
    expect(lookups).toHaveLength(2);
    expect(result).toMatchObject({
      outcome: "failed",
      reason: "usage_exhausted",
    });
  });

  test("admits each further step once and none past the step budget", async () => {
    let asked = 0;
    // Four steps of lookups exhaust a budget of four: the steps after the
    // first are admitted, a fifth is never asked for.
    const { lookups, result } = await runScriptedSubagent(
      [lookupStep, lookupStep, lookupStep, lookupStep, lookupStep],
      {
        nextStepAllowance: () => {
          asked += 1;
          return SUBAGENT_STEP_ALLOWANCE.allowed;
        },
      },
    );

    expect(lookups).toHaveLength(4);
    expect(asked).toBe(3);
    expect(result).toMatchObject({ outcome: "failed", reason: "tool_calls" });
  });

  test("an answer needs no check", async () => {
    const { result } = await runScriptedSubagent([answerStep], {
      nextStepAllowance: () => panic("An answer asks for no next step"),
    });

    expect(result).toMatchObject({ outcome: "completed" });
  });
});
