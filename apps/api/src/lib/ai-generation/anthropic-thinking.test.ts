import { describe, expect, test } from "bun:test";

import {
  BYOK_MODEL_OPTIONS,
  getModelReasoningEfforts,
  getOutputTokenLimit,
  MODEL_TASKS,
  REASONING_EFFORTS,
} from "@stll/ai-catalog";

import {
  anthropicContinuationThinking,
  anthropicOutputCeiling,
  anthropicThinkingOn,
} from "@/api/lib/ai-generation/anthropic-thinking";
import { tanStackModelOptionsForTask } from "@/api/lib/tanstack-ai-models";

const SHORT_REPLY = 120;
const SDK_NON_STREAMING_TOKENS = 21_333;

// From Anthropic's table of thinking types by model: these answer
// `thinking: { type: "disabled" }` with a 400 error.
const ALWAYS_THINKING = [
  "claude-fable-5",
  "claude-fable-5-1",
  "claude-fable-5-2",
  "claude-opus-5-5",
  "claude-opus-5-6",
  "claude-sonnet-5-5",
  "claude-sonnet-5-6",
];

const alwaysThinks = (modelId: string) => ALWAYS_THINKING.includes(modelId);

describe("a Claude model's thinking", () => {
  test("only models that accept it are sent disabled thinking", () => {
    for (const modelId of BYOK_MODEL_OPTIONS.anthropic) {
      expect(anthropicContinuationThinking(modelId), modelId).toEqual(
        alwaysThinks(modelId) ? null : { type: "disabled" },
      );
      expect(anthropicThinkingOn(modelId).type, modelId).not.toBe("disabled");
      for (const task of MODEL_TASKS) {
        for (const reasoningEffort of [undefined, ...REASONING_EFFORTS]) {
          const { thinking } = tanStackModelOptionsForTask({
            modelId,
            organizationId: null,
            provider: "anthropic",
            reasoningEffort,
            task,
          });
          if (alwaysThinks(modelId)) {
            expect(
              thinking?.type,
              `${modelId}/${task}/${reasoningEffort ?? "default"}`,
            ).not.toBe("disabled");
          }
        }
      }
    }
  });

  test("a deployment stella cannot name keeps its request as built", () => {
    expect(anthropicContinuationThinking(undefined)).toBeNull();
    expect(anthropicContinuationThinking("stella-no-such-model")).toBeNull();
  });

  test("a short reply keeps its room on every model, task and effort", () => {
    for (const modelId of BYOK_MODEL_OPTIONS.anthropic) {
      const limit = getOutputTokenLimit(modelId);
      for (const task of MODEL_TASKS) {
        for (const reasoningEffort of [undefined, ...REASONING_EFFORTS]) {
          const options = tanStackModelOptionsForTask({
            modelId,
            organizationId: null,
            provider: "anthropic",
            reasoningEffort,
            task,
          });
          const ceiling = anthropicOutputCeiling({
            limit,
            maxOutputTokens: SHORT_REPLY,
            modelId,
            options,
          });
          const label = `${modelId}/${task}/${reasoningEffort ?? "default"}`;
          const thinks =
            options.thinking === undefined
              ? getModelReasoningEfforts(modelId) !== null
              : options.thinking.type !== "disabled";
          if (thinks) {
            expect(ceiling, label).toBeGreaterThanOrEqual(SHORT_REPLY + 4096);
          } else {
            expect(ceiling, label).toBe(SHORT_REPLY);
          }
          expect(ceiling, label).toBeLessThanOrEqual(SDK_NON_STREAMING_TOKENS);
        }
      }
    }
  });

  test("the reservation never lowers a reply's own allowance", () => {
    for (const maxOutputTokens of [20_000, SDK_NON_STREAMING_TOKENS, 128_000]) {
      expect(
        anthropicOutputCeiling({
          limit: 128_000,
          maxOutputTokens,
          modelId: "claude-opus-5-6",
          options: {},
        }),
      ).toBe(Math.max(maxOutputTokens, SDK_NON_STREAMING_TOKENS));
    }
  });

  test("an unnamed deployment gets room for a model that thinks unasked", () => {
    expect(
      anthropicOutputCeiling({
        limit: undefined,
        maxOutputTokens: SHORT_REPLY,
        modelId: undefined,
        options: {},
      }),
    ).toBe(SHORT_REPLY + 16_384);
  });
});
