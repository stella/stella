import { describe, expect, test } from "bun:test";

import { SERVER_ANALYTICS_EVENTS } from "@/api/lib/analytics/server-analytics";

import { collectJudgeGenerations } from "./judge-generations";

const generation = (model: string, input: number, output: number) => ({
  event: SERVER_ANALYTICS_EVENTS.aiGeneration,
  distinctId: "eval",
  properties: {
    $ai_model: model,
    $ai_input_tokens: input,
    $ai_output_tokens: output,
  },
});

describe("collectJudgeGenerations", () => {
  test("reports nothing before a request ends", () => {
    const generations = collectJudgeGenerations();

    expect(generations.usage()).toBeNull();
    expect(generations.modelIds()).toEqual([]);
  });

  test("sums the tokens of a first request and its repair on one model", () => {
    const generations = collectJudgeGenerations();
    generations.capture(generation("judge-a", 100, 10));
    generations.capture(generation("judge-a", 150, 12));

    expect(generations.usage()).toEqual({
      promptTokens: 250,
      completionTokens: 22,
      totalTokens: 272,
    });
    expect(generations.modelIds()).toEqual(["judge-a"]);
  });

  test("names every model that answered when the call moved to another", () => {
    const generations = collectJudgeGenerations();
    generations.capture(generation("judge-a", 100, 10));
    generations.capture(generation("judge-b", 100, 10));

    expect(generations.modelIds()).toEqual(["judge-a", "judge-b"]);
  });
});
