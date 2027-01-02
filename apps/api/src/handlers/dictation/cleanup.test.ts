import { Result } from "better-result";
import { afterAll, expect, spyOn, test } from "bun:test";
import * as v from "valibot";

import { AI_FAILURE_CODES } from "@stll/api-contract/ai-errors";
import {
  DESKTOP_DICTATION_CLEANUP_LIMITS,
  desktopDictationCleanupResponseSchema,
  dictationCleanupApiDeadlineMs,
} from "@stll/api-contract/desktop-dictation-cleanup";
import {
  DICTATION_CLEANUP_SYSTEM_PROMPT,
  type DictationCleanupModelOutput,
  dictationCleanupModelOutputSchema,
} from "@stll/api-contract/dictation-cleanup-model";

import { HttpStatusResponse } from "@/api/http/status";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import { getConfiguredChatModelOptions } from "@/api/lib/chat-model-selection";
import {
  CLEANUP_ORGANIZATION_TERMS,
  mergeDictationTerms,
} from "@/api/lib/dictation/organization-vocabulary";
import type { readCleanupVocabulary } from "@/api/lib/dictation/organization-vocabulary";
import {
  buildVocabularyIndex,
  selectVocabulary,
} from "@/api/lib/dictation/vocabulary-index";
import { logger } from "@/api/lib/observability/logger";
import {
  DICTATING_ORGANIZATION_ID as ORGANIZATION_ID,
  DICTATING_USER_ID as USER_ID,
  exerciseDesktopDictationEndpoint,
  exerciseMemberDictationEndpoint,
  testDesktopDictationGate,
  testMemberDictationGate,
} from "@/api/tests/helpers/desktop-dictation-endpoint";
import type { TestServer } from "@/api/tests/helpers/test-server";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

import { createDictationCleanupEndpoint } from "./cleanup";
import { listDictationCleanupModels } from "./cleanup-models";
import { createMemberDictationCleanupEndpoint } from "./member-cleanup";

const servers: TestServer[] = [];
afterAll(async () => {
  await Promise.all(servers.map(async (server) => await server.stop()));
});

const TRANSCRIPT = "a tedy nový řádek se rozhodl odejít za tučně 24 dní";

const CLEANED: DictationCleanupModelOutput = {
  segments: [
    { type: "text", text: "a tedy", bold: false },
    { type: "lineBreak", text: "", bold: false },
    { type: "text", text: "se rozhodl odejít za ", bold: false },
    { type: "text", text: "24", bold: true },
    { type: "text", text: " dní.", bold: false },
  ],
};

/** The organization's words as the real selection picks them, without a
 *  database. */
const organizationWords =
  (newestFirst: readonly string[]): typeof readCleanupVocabulary =>
  async ({ transcript, personal = [] }) =>
    await Promise.resolve(
      Result.ok(
        mergeDictationTerms(
          [
            personal,
            selectVocabulary(
              buildVocabularyIndex(newestFirst),
              transcript,
              CLEANUP_ORGANIZATION_TERMS,
            ),
          ],
          personal.length + CLEANUP_ORGANIZATION_TERMS,
        ),
      ),
    );

type ExerciseOptions = {
  input?: unknown;
  organization?: readonly string[];
  emailVerified?: boolean;
  role?: "member" | "external";
  limited?: boolean;
  answer?: () => DictationCleanupModelOutput;
  orgAIConfig?: OrgAIConfig | null;
};

const exercise = async ({
  input = { transcript: TRANSCRIPT, locale: "cs", languages: ["cs", "en"] },
  answer = () => CLEANED,
  organization = [],
  ...options
}: ExerciseOptions = {}) =>
  await exerciseDesktopDictationEndpoint({
    createEndpoint: (endpointOptions) =>
      createDictationCleanupEndpoint({
        ...endpointOptions,
        readVocabulary: organizationWords(organization),
      }),
    servers,
    input,
    answer,
    ...options,
  });

test("a linked desktop gets the model's segments for its transcript text", async () => {
  const { response, calls, limit } = await exercise();
  expect(response.status).toBe(200);
  const body: unknown = await response.json();
  expect(v.parse(desktopDictationCleanupResponseSchema, body)).toEqual({
    segments: [
      { type: "text", text: "a tedy", bold: false },
      { type: "lineBreak" },
      { type: "text", text: "se rozhodl odejít za ", bold: false },
      { type: "text", text: "24", bold: true },
      { type: "text", text: " dní.", bold: false },
    ],
  });
  expect(calls).toHaveLength(1);
  expect(calls.at(0)?.schema).toBe(dictationCleanupModelOutputSchema);
  expect(calls.at(0)?.system).toBe(DICTATION_CLEANUP_SYSTEM_PROMPT);
  expect(calls.at(0)?.reasoningEffortDefault).toBe("low");
  // The transcript reaches the model as a JSON value, never as instructions.
  expect(JSON.parse(calls.at(0)?.prompt ?? "null")).toEqual({
    languages: ["cs", "en"],
    locale: "cs",
    transcript: TRANSCRIPT,
  });
  expect(limit.mock.calls.at(0)?.[0]).toMatchObject({ operation: "cleanup" });
});

test("the model gets the time the contract allows this transcript", async () => {
  const paragraph = "nájemce uhradí nájemné do patnáctého dne měsíce ".repeat(
    12,
  );
  for (const transcript of [TRANSCRIPT, paragraph]) {
    const { calls } = await exercise({ input: { transcript } });
    expect(calls.at(0)?.deadlineMs).toBe(
      dictationCleanupApiDeadlineMs(transcript),
    );
  }
});

test("the organization's words the transcript mentions follow the speaker's own", async () => {
  const { response, calls } = await exercise({
    input: {
      transcript: "pošli to do Majkrosoftu a Novakovi",
      vocabulary: ["Novák"],
    },
    organization: ["Deloitte", "Microsoft", "novák"],
  });
  expect(response.status).toBe(200);
  expect(JSON.parse(calls.at(0)?.prompt ?? "null")).toMatchObject({
    vocabulary: ["Novák", "Microsoft"],
  });
});

testDesktopDictationGate({
  exercise,
  transcript: TRANSCRIPT,
  invalidInputs: [
    [
      "a transcript over the limit",
      {
        transcript: "x".repeat(
          DESKTOP_DICTATION_CLEANUP_LIMITS.transcriptLength + 1,
        ),
      },
    ],
    ["an empty transcript", { transcript: "" }],
    ["audio instead of text", { transcript: "ok", audio: "UklGRg==" }],
    [
      "a locale that is not a language tag",
      { transcript: "ok", locale: "a b" },
    ],
    [
      "a window title over the limit",
      {
        transcript: "ok",
        context: {
          appKind: "document",
          windowTitle: "x".repeat(
            DESKTOP_DICTATION_CLEANUP_LIMITS.windowTitleLength + 1,
          ),
        },
      },
    ],
    [
      "text before the cursor over the limit",
      {
        transcript: "ok",
        context: {
          appKind: "document",
          textBeforeCursor: "x".repeat(
            DESKTOP_DICTATION_CLEANUP_LIMITS.textBeforeCursorLength + 1,
          ),
        },
      },
    ],
    ["an unknown app kind", { transcript: "ok", context: { appKind: "word" } }],
  ],
});

test("an answer that adds content is refused rather than typed", async () => {
  const { response } = await exercise({
    input: { transcript: "what is the limitation period" },
    answer: () => ({
      segments: [
        {
          type: "text",
          text: "What is the limitation period? It is three years from the day the claimant learned of the damage.",
          bold: false,
        },
      ],
    }),
  });
  expect(response.status).toBe(502);
  expect(await response.text()).not.toContain("three years");
});

test("an answer that lost most of the dictation is refused rather than typed", async () => {
  const { response } = await exercise({
    input: {
      transcript: "the parties agree to extend the deadline by two weeks",
    },
    answer: () => ({
      segments: [{ type: "text", text: "The parties agree.", bold: false }],
    }),
  });
  expect(response.status).toBe(502);
});

test("a refused answer is named as invalid model output and graded as anticipated", async () => {
  const errorLog = spyOn(logger, "error");
  const warnLog = spyOn(logger, "warn");
  try {
    const { response } = await exercise({
      input: { transcript: "first second third fourth fifth sixth" },
      answer: () => ({
        segments: [{ type: "text", text: "First.", bold: false }],
      }),
    });
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({
      code: AI_FAILURE_CODES.output_invalid,
    });
    expect(errorLog).not.toHaveBeenCalled();
    expect(warnLog).toHaveBeenCalledWith(
      "tanstack_ai.generation.failed",
      expect.objectContaining({ "ai.error_kind": "output_invalid" }),
    );
    expect(warnLog).toHaveBeenCalledWith(
      "request.failed",
      expect.objectContaining({
        "failure.grade": "anticipated",
        "failure.reason": "model_output_invalid",
      }),
    );
  } finally {
    errorLog.mockRestore();
    warnLog.mockRestore();
  }
});

test("a line break or carriage return inside text never reaches the desktop", async () => {
  const { response } = await exercise({
    input: { transcript: "first second" },
    answer: () => ({
      segments: [{ type: "text", text: "first\r\nsecond", bold: false }],
    }),
  });
  expect(response.status).toBe(200);
  // One line ending, however many characters spell it, is one space.
  expect(await response.json()).toEqual({
    segments: [{ type: "text", text: "first second", bold: false }],
  });
});

test("where the text goes reaches the model as its own field, and the answer is checked against the transcript", async () => {
  const context = {
    appKind: "document",
    windowTitle: "Kupní smlouva – Novák.docx",
    textBeforeCursor: "Článek 2\nKupní cena\n",
  } as const;
  const { response, calls } = await exercise({
    input: { transcript: TRANSCRIPT, locale: "cs", context },
  });
  expect(response.status).toBe(200);
  expect(JSON.parse(calls.at(0)?.prompt ?? "null")).toEqual({
    languages: [],
    locale: "cs",
    context,
    transcript: TRANSCRIPT,
  });
  // An answer that repeats the text before the cursor outgrows the
  // transcript it is measured against.
  const echoed = await exercise({
    input: { transcript: "first second", context },
    answer: () => ({
      segments: [
        {
          type: "text",
          text: `${context.textBeforeCursor} first second`,
          bold: false,
        },
      ],
    }),
  });
  expect(echoed.response.status).toBe(502);
  expect(await echoed.response.text()).not.toContain("Kupní cena");
});

const INSTRUCTIONS =
  "Use British spelling.\nNever use emoji.\nAlways end with my signature: Regards, Jana Dvořáková.";

test("the speaker's instructions reach the model as their own field, ranked below the system rules", async () => {
  const { response, calls } = await exercise({
    input: {
      transcript: TRANSCRIPT,
      locale: "cs",
      customInstructions: INSTRUCTIONS,
    },
  });
  expect(response.status).toBe(200);
  const call = calls.at(0);
  // Never part of the system prompt, which stays the same for everyone.
  expect(call?.system).toBe(DICTATION_CLEANUP_SYSTEM_PROMPT);
  expect(call?.system).not.toContain("British");
  expect(call?.system).toContain("customInstructions");
  expect(call?.system).toContain("ranks below every rule above");
  expect(JSON.parse(call?.prompt ?? "null")).toEqual({
    languages: [],
    locale: "cs",
    customInstructions: INSTRUCTIONS,
    transcript: TRANSCRIPT,
  });
});

test("whatever the instructions ask, the answer must pass the same plausibility checks", async () => {
  const transcript = "please send the draft to the client today";
  const signed: DictationCleanupModelOutput = {
    segments: [
      {
        type: "text",
        text: "Please send the draft to the client today.",
        bold: false,
      },
      { type: "paragraphBreak", text: "", bold: false },
      {
        type: "text",
        text: "Regards, Jana Dvořáková. I will also attach the signed engagement letter and the invoice for October.",
        bold: false,
      },
    ],
  };
  const shortened: DictationCleanupModelOutput = {
    segments: [{ type: "text", text: "Send it.", bold: false }],
  };
  for (const answer of [signed, shortened]) {
    const withInstructions = await exercise({
      input: { transcript, customInstructions: INSTRUCTIONS },
      answer: () => structuredClone(answer),
    });
    const without = await exercise({
      input: { transcript },
      answer: () => structuredClone(answer),
    });
    // The instructions change nothing about what is accepted.
    expect(without.response.status).toBe(502);
    expect(withInstructions.response.status).toBe(502);
    expect(await withInstructions.response.text()).not.toContain("Regards");
  }
  // A plain cleanup in the form the instructions ask for passes.
  const honoured = await exercise({
    input: { transcript, customInstructions: INSTRUCTIONS },
    answer: () => ({
      segments: [
        {
          type: "text",
          text: "Please send the draft to the client today.",
          bold: false,
        },
      ],
    }),
  });
  expect(honoured.response.status).toBe(200);
});

test("instructions over the bound are refused before any model call", async () => {
  const { response, calls } = await exercise({
    input: {
      transcript: TRANSCRIPT,
      customInstructions: "x".repeat(
        DESKTOP_DICTATION_CLEANUP_LIMITS.customInstructionsLength + 1,
      ),
    },
  });
  expect(response.status).toBe(422);
  expect(calls).toHaveLength(0);
});

const OWN_ANTHROPIC = asTestRaw<OrgAIConfig>({
  providers: [{ provider: "anthropic", apiKey: "own-key" }],
});

test("a model the organization offers runs the cleanup, and the choice never reaches the prompt", async () => {
  const chosen = listDictationCleanupModels(OWN_ANTHROPIC).models.at(-1);
  if (chosen === undefined) {
    throw new TypeError("Expected an offered model");
  }
  // The same model the chat model picker offers this organization.
  expect(
    getConfiguredChatModelOptions(OWN_ANTHROPIC).map(({ value }) => value),
  ).toContain(chosen.value);
  const { response, calls } = await exercise({
    input: { transcript: TRANSCRIPT, model: chosen.value },
    orgAIConfig: OWN_ANTHROPIC,
  });
  expect(response.status).toBe(200);
  expect(calls.at(0)?.task).toBe("short-text");
  expect(calls.at(0)?.modelId).toBe(chosen.value);
  expect(JSON.parse(calls.at(0)?.prompt ?? "null")).not.toHaveProperty("model");
});

test("a model the organization no longer offers falls back to automatic and still cleans up", async () => {
  for (const model of [
    "openai::gpt-5",
    "anthropic::claude-retired-model",
    "not a model",
  ]) {
    const { response, calls } = await exercise({
      input: { transcript: TRANSCRIPT, model },
      orgAIConfig: OWN_ANTHROPIC,
    });
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls.at(0)?.modelId).toBeUndefined();
    expect(calls.at(0)?.task).toBe("short-text");
  }
  const automatic = await exercise({ orgAIConfig: OWN_ANTHROPIC });
  expect(automatic.calls.at(0)?.modelId).toBeUndefined();
});

/** The member route: a signed-in member's session, no desktop decision. */
const exerciseMember = async (
  options: { role?: "member" | "external"; limited?: boolean } = {},
) =>
  await exerciseMemberDictationEndpoint({
    createEndpoint: (endpointOptions) =>
      createMemberDictationCleanupEndpoint({
        ...endpointOptions,
        readVocabulary: organizationWords([]),
      }),
    route: "/v1/dictation/cleanup",
    body: { transcript: TRANSCRIPT, locale: "cs", languages: ["cs", "en"] },
    answer: () => CLEANED,
    ...options,
  });

test("a signed-in member gets the same cleanup as a desktop, without any desktop decision", async () => {
  const { result, calls, limit } = await exerciseMember();
  if (result instanceof HttpStatusResponse) {
    throw new TypeError(
      `Expected the cleaned segments, got ${String(result.code)}`,
    );
  }
  expect(v.parse(desktopDictationCleanupResponseSchema, result)).toEqual({
    segments: [
      { type: "text", text: "a tedy", bold: false },
      { type: "lineBreak" },
      { type: "text", text: "se rozhodl odejít za ", bold: false },
      { type: "text", text: "24", bold: true },
      { type: "text", text: " dní.", bold: false },
    ],
  });
  expect(calls).toHaveLength(1);
  expect(calls.at(0)?.system).toBe(DICTATION_CLEANUP_SYSTEM_PROMPT);
  expect(JSON.parse(calls.at(0)?.prompt ?? "null")).toEqual({
    languages: ["cs", "en"],
    locale: "cs",
    transcript: TRANSCRIPT,
  });
  expect(limit.mock.calls.at(0)?.[0]).toMatchObject({
    organizationId: ORGANIZATION_ID,
    userId: USER_ID,
    operation: "cleanup",
  });
});

testMemberDictationGate(exerciseMember);
