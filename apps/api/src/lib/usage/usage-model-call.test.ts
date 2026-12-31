import { describe, expect, test } from "bun:test";

import {
  adapterTokenCounts,
  NO_TOKENS_REPORTED,
  TOKENS_NOT_REPORTED,
  usageModelCallColumns,
} from "@/api/lib/usage/usage-model-call";

const NO_COUNTS = {
  inputTokens: null,
  outputTokens: null,
  cacheReadTokens: null,
  cacheWriteTokens: null,
  reasoningTokens: null,
};

describe("an adapter's token counts", () => {
  test("keeps what the provider reported, a zero cache or reasoning count included", () => {
    const reported = {
      input: 1200,
      output: 8,
      cacheRead: 0,
      cacheWrite: 300,
      reasoning: 0,
    };
    expect(adapterTokenCounts(reported)).toEqual(reported);
  });

  test("reads the zeros an adapter writes for absent counts as not reported", () => {
    expect(adapterTokenCounts({ input: 0, output: 0 })).toEqual(
      NO_TOKENS_REPORTED,
    );
    expect(adapterTokenCounts({ input: 24, output: 0 })).toEqual({
      ...NO_TOKENS_REPORTED,
      input: 24,
    });
    expect(adapterTokenCounts({ input: 0, output: 12 })).toEqual({
      ...NO_TOKENS_REPORTED,
      output: 12,
    });
  });

  test.each([
    undefined,
    null,
    "12",
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    2 ** 31,
  ])("does not keep a malformed count (%p)", (malformed) => {
    expect(
      adapterTokenCounts({
        input: malformed,
        output: malformed,
        cacheRead: malformed,
        cacheWrite: malformed,
        reasoning: malformed,
      }),
    ).toEqual(NO_TOKENS_REPORTED);
  });
});

describe("the columns of a model call", () => {
  test("names the model asked for only where another answered", () => {
    const call = {
      provider: "openrouter",
      requestedModelId: "openai/gpt-6-sol",
      tokens: NO_TOKENS_REPORTED,
    } as const;
    const same = {
      modelProvider: "openrouter",
      modelId: "openai/gpt-6-sol",
      requestedModelId: null,
      ...NO_COUNTS,
    } as const;
    expect(
      usageModelCallColumns({ ...call, answeredModelId: "openai/gpt-6-sol" }),
    ).toEqual({
      ...same,
    });
    expect(
      usageModelCallColumns({ ...call, answeredModelId: undefined }),
    ).toEqual(same);
    expect(
      usageModelCallColumns({
        ...call,
        answeredModelId: "anthropic/claude-sonnet-4.6",
      }),
    ).toEqual({
      ...same,
      modelId: "anthropic/claude-sonnet-4.6",
      requestedModelId: "openai/gpt-6-sol",
    });
  });

  test.each(["", "/srv/models/private.gguf", "two words", "a".repeat(257)])(
    "keeps the model asked for when the answering name is no model id (%p)",
    (answeredModelId) => {
      expect(
        usageModelCallColumns({
          provider: "mistral",
          requestedModelId: "mistral-large-4",
          answeredModelId,
          tokens: { ...NO_TOKENS_REPORTED, input: 7 },
        }),
      ).toEqual({
        modelProvider: "mistral",
        modelId: "mistral-large-4",
        requestedModelId: null,
        ...NO_COUNTS,
        inputTokens: 7,
      });
    },
  );

  test("keeps only the configured id for an organization's own server", () => {
    expect(
      usageModelCallColumns({
        provider: "openai_compatible",
        requestedModelId: "qwen3:32b",
        answeredModelId: "Lease-Novak.pdf",
        tokens: NO_TOKENS_REPORTED,
      }),
    ).toEqual({
      modelProvider: "openai_compatible",
      modelId: "qwen3:32b",
      requestedModelId: null,
      ...NO_COUNTS,
    });
  });

  test("stores an unreported count as null, never as 0", () => {
    const columns = usageModelCallColumns({
      provider: "openai",
      requestedModelId: "gpt-6-luna",
      answeredModelId: undefined,
      tokens: { ...NO_TOKENS_REPORTED, output: 0 },
    });
    expect(columns.outputTokens).toBe(0);
    expect(columns.inputTokens).toBeNull();
    expect(NO_TOKENS_REPORTED.input).toBe(TOKENS_NOT_REPORTED);
  });
});
