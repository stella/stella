import type { AnyTextAdapter } from "@tanstack/ai";
import { describe, expect, test } from "bun:test";

import type { SafeDb } from "@/api/db/safe-db";
import type { AIUsageMetering } from "@/api/lib/analytics/tanstack-ai";
import { toSafeId } from "@/api/lib/branded-types";
import { DOCX_TEXT_INSTRUCTION } from "@/api/lib/docx/text-instruction";
import {
  DocumentTooLargeError,
  WorkflowIntegrationError,
} from "@/api/lib/errors/tagged-errors";
import type { ResolvedTanStackTextModel } from "@/api/lib/tanstack-ai-models";
import { isRecord } from "@/api/lib/type-guards";
import type { AnswerShape } from "@/api/lib/workflow/ai-answer-schema";
import {
  buildWorkflowAIAnalyticsProps,
  generateWorkflowData,
  resolveClauseAnswerShapes,
} from "@/api/lib/workflow/ai-generate-batch";
import { buildJustificationFilenames } from "@/api/lib/workflow/generate-batch";
import type {
  PreparedDocxFile,
  PreparedInputFile,
} from "@/api/lib/workflow/generate-batch";
import type { TextInput } from "@/api/lib/workflow/generate-batch-shared";
import type { AIBatchProperty } from "@/api/lib/workflow/get-execution-plan";
import { requestBudgetBytesForTask } from "@/api/lib/workflow/request-budget";
import { createScriptedTextAdapter } from "@/api/tests/helpers/chat-round-trip";
import { testUsageMetering } from "@/api/tests/helpers/model-analytics";
import { testModelAdmission } from "@/api/tests/helpers/model-dispatch-admission";
import { createTestModelPdf } from "@/api/tests/helpers/model-pdf";

const modelPdf = await createTestModelPdf();

const organizationId = toSafeId<"organization">("organization-1");
const userId = toSafeId<"user">("user-1");
const workspaceId = toSafeId<"workspace">("workspace-1");

describe("buildWorkflowAIAnalyticsProps", () => {
  test("threads workflow usage metering into AI analytics props", () => {
    const safeDb: SafeDb = async () => {
      throw new Error("safeDb should not be called by this test");
    };
    const usageMetering = {
      actionType: "background",
      organizationId,
      safeDb,
      serviceTier: "flex",
      userId,
      workspaceId,
    } satisfies AIUsageMetering;

    const props = buildWorkflowAIAnalyticsProps({
      entityVersionId: "entity-version-1",
      organizationId,
      orgAIConfig: null,
      propertyCount: 2,
      usageMetering,
      workspaceId,
    });

    expect(props).toMatchObject({
      feature: "workflow.generate-batch",
      modelTask: "pdf",
      properties: {
        entity_version_id: "entity-version-1",
        organization_id: organizationId,
        property_count: 2,
        workspace_id: workspaceId,
      },
      sessionId: "entity-version-1",
      usageMetering,
    });
  });
});

class ProviderStatusError extends Error {
  override name = "ProviderStatusError";
  readonly status = 503;
}

test.each([
  {
    failure: "an unavailable provider",
    thrown: new ProviderStatusError("Synthetic provider outage"),
    failureReason: "provider_unavailable",
    // An outage is retried; an unknown error is not.
    attempts: 3,
  },
  {
    failure: "an error no provider is known to raise",
    thrown: new Error("Synthetic workflow generative failure"),
    failureReason: "tagged_failure",
    attempts: 1,
  },
])(
  "a fully planned workflow batch carries the grade of $failure",
  async ({ thrown, failureReason, attempts }) => {
    const property = {
      id: toSafeId<"property">("planned-contract-kind"),
      status: "stale",
      answerShape: "value",
      content: {
        version: 1,
        type: "single-select",
        options: [{ value: "Purchase agreement", color: "gray" }],
        fallback: null,
      },
      dependencies: [],
      tool: {
        version: 1,
        type: "ai-model",
        prompt: "Which kind of contract is this?",
      },
    } satisfies AIBatchProperty;
    let providerCalls = 0;
    const adapter = {
      ...createScriptedTextAdapter([]),
      structuredOutput: async () => {
        providerCalls += 1;
        throw thrown;
      },
    } satisfies AnyTextAdapter;
    const model = {
      adapter,
      keySource: "byok",
      modelId: "test-model",
      provider: "openai",
      modelOptions: {},
    } as const satisfies ResolvedTanStackTextModel;
    const result = await generateWorkflowData({
      usageMetering: testUsageMetering(),
      files: [],
      properties: [property],
      filenames: [],
      textInputs: [
        {
          propertyId: property.id,
          value: "The agreement is a purchase agreement.",
          valueKind: "content",
        },
      ],
      linkedSkillsMessage: null,
      abortSignal: new AbortController().signal,
      entityVersionId: "entity-version-1",
      organizationId,
      workspaceId,
      admission: testModelAdmission(organizationId),
      orgAIConfig: null,
      managedAIResidency: "eu",
      promptCachingEnabled: false,
      serviceTier: "standard",
      decisionModel: null,
      resolveTextModel: async () => model,
    });
    expect(providerCalls).toBe(attempts);
    expect(result.isErr()).toBe(true);
    if (result.isOk()) {
      throw new Error(
        "Expected a fully planned provider failure to fail the batch",
      );
    }
    expect(WorkflowIntegrationError.is(result.error)).toBe(true);
    expect(result.error.message).toBe(
      "Workflow typed decision could not be completed",
    );
    expect(result.error.cause).toMatchObject({
      propertyId: property.id,
      failureReason,
      source: "generative",
    });
  },
);

describe("resolveClauseAnswerShapes", () => {
  const property = (answerShape: AnswerShape): AIBatchProperty => ({
    id: toSafeId<"property">(answerShape),
    status: "stale",
    answerShape,
    content: { version: 1, type: "text" },
    dependencies: [],
    tool: { version: 1, type: "ai-model", prompt: "Question?" },
  });
  const docx = {
    kind: "docx",
    fileFieldId: toSafeId<"field">("docx_field"),
    fileId: "docx",
    simplifiedName: "F0",
    paragraphHashes: new Map(),
    blocks: [],
  } as const satisfies PreparedDocxFile;
  const pdf = {
    kind: "pdf",
    fileFieldId: toSafeId<"field">("pdf_field"),
    fileId: "pdf",
    simplifiedName: "F1",
    content: modelPdf,
    mimeType: "application/pdf",
    pageCount: 1,
  } as const satisfies PreparedInputFile;
  const extracted = {
    kind: "extracted-text",
    fileFieldId: toSafeId<"field">("text_field"),
    fileId: "text",
    simplifiedName: "F2",
    content: "Text.",
  } as const satisfies PreparedInputFile;
  const textInput = {
    propertyId: toSafeId<"property">("input"),
    value: "A value.",
    valueKind: "content",
  } as const satisfies TextInput;
  const labelInput = {
    ...textInput,
    valueKind: "label",
  } as const satisfies TextInput;

  const shapeFor = (
    files: readonly PreparedInputFile[],
    textInputs: readonly TextInput[] = [],
  ) =>
    resolveClauseAnswerShapes([property("clause-summary")], {
      files,
      textInputs,
    }).at(0)?.answerShape;

  test("only a batch of DOCX blocks answers with a summary", () => {
    expect(shapeFor([docx])).toBe("clause-summary");
    expect(shapeFor([pdf])).toBe("clause-quote");
    expect(shapeFor([extracted])).toBe("clause-quote");
  });

  test("one source without blocks makes the whole batch quote", () => {
    expect(shapeFor([docx, pdf])).toBe("clause-quote");
    expect(shapeFor([docx, extracted])).toBe("clause-quote");
    expect(shapeFor([docx], [textInput])).toBe("clause-quote");
  });

  describe("an input that gates the column", () => {
    const gated = {
      ...property("clause-summary"),
      dependencies: [
        {
          dependsOnPropertyId: textInput.propertyId,
          condition: {
            type: "compare",
            left: { type: "property", propertyId: textInput.propertyId },
            op: "eq",
            right: { type: "literal", value: "A value." },
          },
        },
      ],
    } as const satisfies AIBatchProperty;
    const gatedShape = (
      files: readonly PreparedInputFile[],
      input: TextInput,
    ) =>
      resolveClauseAnswerShapes([gated], {
        files,
        textInputs: [input],
      }).at(0)?.answerShape;

    test("is not a source when it is a select label", () => {
      expect(gatedShape([docx], labelInput)).toBe("clause-summary");
      expect(gatedShape([docx, pdf], labelInput)).toBe("clause-quote");
    });

    test("is a source when it can hold clause wording", () => {
      expect(gatedShape([docx], textInput)).toBe("clause-quote");
    });
  });

  test("a value answer is the same whatever the sources", () => {
    expect(
      resolveClauseAnswerShapes([property("value")], {
        files: [pdf],
        textInputs: [],
      }).at(0)?.answerShape,
    ).toBe("value");
  });
});

describe("a request over its model's budget", () => {
  const property = {
    id: toSafeId<"property">("governing-law"),
    status: "stale",
    answerShape: "value",
    content: { version: 1, type: "text" },
    dependencies: [],
    tool: { version: 1, type: "ai-model", prompt: "Which law governs?" },
  } satisfies AIBatchProperty;

  const docxWithBlocks = (texts: readonly string[]): PreparedDocxFile => ({
    kind: "docx",
    fileFieldId: toSafeId<"field">("field-1"),
    fileId: "file-1",
    simplifiedName: "F0",
    paragraphHashes: new Map(),
    blocks: texts.map((text, index) => ({
      id: `seq-${String(index)}`,
      kind: "paragraph",
      statedNumbering: { kind: "inherit" },
      text,
    })),
  });

  // The same budget generateWorkflowData resolves for this organization.
  const taskBudget = () =>
    requestBudgetBytesForTask("pdf", null, {
      dataClass: "customer",
      organizationId,
      modelTier: testModelAdmission(organizationId).modelTier,
    });

  const generate = async (
    file: PreparedDocxFile,
    textInputs: TextInput[] = [],
    options: {
      linkedSkillsMessage?: string;
      promptCachingEnabled?: boolean;
      succeed?: boolean;
    } = {},
  ) => {
    const sentRequests: unknown[] = [];
    const record = (request: unknown) => {
      sentRequests.push(request);
      throw new Error("Synthetic provider failure");
    };
    const data = {
      [property.id]: { answer: "English law", justification: [] },
    };
    const scripted = createScriptedTextAdapter([
      { type: "text", text: JSON.stringify(data), finishReason: "stop" },
    ]);
    const adapter: AnyTextAdapter = options.succeed
      ? {
          ...scripted,
          async *chatStream(request) {
            sentRequests.push(request);
            yield* scripted.chatStream(request);
          },
          structuredOutput: async ({ chatOptions }) => {
            sentRequests.push(chatOptions);
            return { data, rawText: JSON.stringify(data) };
          },
        }
      : {
          ...createScriptedTextAdapter([]),
          chatStream: record,
          structuredOutput: record,
        };
    const result = await generateWorkflowData({
      usageMetering: testUsageMetering(),
      files: [file],
      properties: [property],
      filenames: buildJustificationFilenames([file]),
      textInputs,
      linkedSkillsMessage: options.linkedSkillsMessage ?? null,
      abortSignal: new AbortController().signal,
      entityVersionId: "entity-version-1",
      organizationId,
      workspaceId,
      admission: testModelAdmission(organizationId),
      orgAIConfig: null,
      managedAIResidency: "eu",
      promptCachingEnabled: options.promptCachingEnabled ?? false,
      serviceTier: "standard",
      decisionModel: null,
      resolveTextModel: async () => ({
        adapter,
        keySource: "byok",
        modelId: "test-model",
        provider: options.succeed ? "anthropic" : "openai",
        modelOptions: {},
      }),
    });
    return { result, sentRequests };
  };

  test("the model is told what DOCX text holds and is promised no review marks", async () => {
    const { sentRequests } = await generate(
      docxWithBlocks(["The rent is 120."]),
      [],
      { succeed: true },
    );
    const sent = JSON.stringify(sentRequests);
    expect(sent).toContain("The rent is 120.");
    expect(sent).toContain(JSON.stringify(DOCX_TEXT_INSTRUCTION).slice(1, -1));
    expect(sent).not.toContain("<review-");
  });

  test("sends exactly the final static cache marker and completes the workflow result", async () => {
    const { result, sentRequests } = await generate(
      docxWithBlocks(["Contract terms"]),
      [],
      {
        linkedSkillsMessage: "Linked skill instructions",
        promptCachingEnabled: true,
        succeed: true,
      },
    );
    expect(result.isOk()).toBe(true);
    if (result.isErr()) {
      expect.unreachable("Expected completed workflow data");
    }
    expect(result.value.output[property.id]).toEqual({
      answer: "English law",
      justification: [],
    });
    expect(sentRequests).toHaveLength(1);
    expect(sentRequests[0]).toHaveProperty(
      "messages.0.content",
      expect.arrayContaining([
        {
          type: "text",
          content: "Linked skill instructions",
          metadata: { cache_control: { type: "ephemeral", ttl: "5m" } },
        },
      ]),
    );
    // The system prompt owns a separate marker. The user content has exactly
    // the document, final static skills part, and dynamic question part.
    expect(sentRequests[0]).toHaveProperty("messages.0.content.length", 3);
    expect(sentRequests[0]).not.toHaveProperty(
      "messages.0.content.0.metadata.cache_control",
    );
    expect(sentRequests[0]).not.toHaveProperty(
      "messages.0.content.2.metadata.cache_control",
    );
  });

  test("accumulates serial chunks in property order and lets the later repeated key win", async () => {
    const properties = Array.from({ length: 20 }, (_, index) => ({
      ...property,
      id: toSafeId<"property">(`chunk-property-${String(index)}`),
    }));
    const first = properties[0];
    if (first === undefined) {
      expect.unreachable("Expected a first property");
    }
    const requested = [...properties, first];
    const chunks: string[][] = [];
    const expected = new Map<string, { answer: string; justification: [] }>();
    let active = 0;
    let peak = 0;
    const adapter = {
      ...createScriptedTextAdapter([]),
      structuredOutput: async ({ outputSchema }) => {
        if (!isRecord(outputSchema) || !isRecord(outputSchema.properties)) {
          expect.unreachable("Expected an object output schema");
        }
        const keys = Object.keys(outputSchema.properties);
        chunks.push(keys);
        active += 1;
        peak = Math.max(peak, active);
        await Promise.resolve();
        const entries = keys.map((key) => {
          const value = {
            answer: `Chunk ${String(chunks.length)}`,
            justification: [],
          } satisfies { answer: string; justification: [] };
          expected.set(key, value);
          return [key, value] as const;
        });
        active -= 1;
        const data = Object.fromEntries(entries);
        return { data, rawText: JSON.stringify(data) };
      },
    } satisfies AnyTextAdapter;
    const result = await generateWorkflowData({
      usageMetering: testUsageMetering(),
      files: [],
      properties: requested,
      filenames: [],
      textInputs: [],
      linkedSkillsMessage: null,
      abortSignal: new AbortController().signal,
      entityVersionId: "entity-version-chunked",
      organizationId,
      workspaceId,
      admission: testModelAdmission(organizationId),
      orgAIConfig: null,
      managedAIResidency: "eu",
      promptCachingEnabled: false,
      serviceTier: "standard",
      decisionModel: null,
      resolveTextModel: async () => ({
        adapter,
        keySource: "byok",
        modelId: "test-model",
        provider: "anthropic",
        modelOptions: {},
      }),
    });
    expect(result.isOk()).toBe(true);
    if (result.isErr()) {
      expect.unreachable("Expected completed chunked output");
    }
    expect(chunks.length).toBeGreaterThan(1);
    expect(peak).toBe(1);
    expect(chunks.flat()).toEqual(requested.map(({ id }) => id));
    expect(Object.keys(result.value.output)).toEqual(
      properties.map(({ id }) => id),
    );
    expect(result.value.output).toEqual(Object.fromEntries(expected));
    expect(result.value.output[first.id]?.answer).toBe(
      `Chunk ${String(chunks.length)}`,
    );
  });

  test("sends the model a cut document, within the budget", async () => {
    const budget = taskBudget();
    const file = docxWithBlocks(["c".repeat(budget + 50_000)]);

    const { sentRequests } = await generate(file);
    const sent = JSON.stringify(sentRequests.at(0));

    expect(sent).toContain("c[… text withheld …]c");
    expect(sent).toContain("seq-0");
    expect(sent).not.toContain("c".repeat(budget));
  });

  test("leaves room for the answers of earlier columns", async () => {
    const text = "c".repeat(taskBudget() - 1000);
    const file = docxWithBlocks([text]);
    const textInputs: TextInput[] = [
      {
        propertyId: property.id,
        value: "a".repeat(10_000),
        valueKind: "content",
      },
    ];

    const whole = await generate(file);
    const beside = await generate(file, textInputs);

    expect(JSON.stringify(whole.sentRequests.at(0))).toContain(text);
    expect(JSON.stringify(beside.sentRequests.at(0))).not.toContain(text);
  });

  test("refuses with a typed error, with no model call", async () => {
    const budget = taskBudget();
    const file = docxWithBlocks(["c".repeat(budget * 3)]);

    const { result, sentRequests } = await generate(file);

    expect(sentRequests).toEqual([]);
    expect(result.isErr() && DocumentTooLargeError.is(result.error)).toBe(true);
  });
});
