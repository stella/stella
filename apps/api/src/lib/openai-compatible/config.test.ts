import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import * as v from "valibot";

import { assertProperty } from "@stll/property-testing";

import {
  normalizeOpenAICompatibleBaseURL,
  openAICompatibleConfigState,
  openAICompatibleModelsSchema,
} from "@/api/lib/openai-compatible/config";

const PUBLIC = { type: "public" } as const;
const LISTED = {
  type: "operator-private-origins",
  origins: ["http://model-server:8000"],
} as const;

const MODEL = {
  id: "local-chat",
  toolCalling: "supported",
  replyStart: "answer",
  contextWindowTokens: 32_768,
} as const;

describe("an OpenAI-compatible base URL", () => {
  test("normalizing is a fixed point: a stored URL reads back as itself", async () => {
    await assertProperty(
      "normalizing is a fixed point: a stored URL reads back as itself",
      fc.property(
        fc.constantFrom(
          "https://models.example.com",
          "http://model-server:8000",
        ),
        fc.array(fc.constantFrom("v1", "api", "openai", "llm-1"), {
          maxLength: 3,
        }),
        fc.nat({ max: 3 }),
        fc.constantFrom("", " ", "\n"),
        (origin, segments, slashes, padding) => {
          const raw = `${padding}${origin}/${segments.join("/")}${"/".repeat(slashes)}${padding}`;
          const first = normalizeOpenAICompatibleBaseURL(raw, LISTED);
          expect(first.ok).toBe(true);
          if (!first.ok) {
            return;
          }
          expect(first.baseURL.endsWith("/")).toBe(false);
          expect(
            normalizeOpenAICompatibleBaseURL(first.baseURL, LISTED),
          ).toEqual(first);
        },
      ),
    );
  });

  test("a private or plain-HTTP server needs the operator's listing", () => {
    for (const endpoint of [
      "http://model-server:8000/v1",
      "http://models.example.com/v1",
      "https://localhost:8443/v1",
      "https://10.0.0.5/v1",
    ]) {
      expect(normalizeOpenAICompatibleBaseURL(endpoint, PUBLIC).ok).toBe(false);
    }
    expect(
      normalizeOpenAICompatibleBaseURL("http://model-server:8000/v1", LISTED),
    ).toEqual({ ok: true, baseURL: "http://model-server:8000/v1" });
  });

  test("credentials, queries and fragments are refused, listed or not", () => {
    for (const endpoint of [
      "https://user:secret@models.example.com/v1",
      "https://models.example.com/v1?key=1",
      "http://model-server:8000/v1#x",
    ]) {
      expect(normalizeOpenAICompatibleBaseURL(endpoint, LISTED).ok).toBe(false);
    }
  });

  test("a stored private origin the operator unlisted needs validation again", () => {
    const stored = { baseURL: "http://model-server:8000/v1", models: [MODEL] };
    expect(openAICompatibleConfigState(stored, LISTED)).toMatchObject({
      status: "validated",
    });
    expect(openAICompatibleConfigState(stored, PUBLIC)).toEqual({
      status: "needs-validation",
      reason: "endpoint-not-allowed",
    });
  });
});

describe("the listed models", () => {
  test("ids are unique, bounded in number and match the pattern", () => {
    expect(v.is(openAICompatibleModelsSchema, [MODEL])).toBe(true);
    for (const models of [
      [],
      [MODEL, MODEL],
      [{ ...MODEL, id: "has space" }],
      [{ ...MODEL, contextWindowTokens: 100 }],
      [{ ...MODEL, toolCalling: "maybe" }],
      Array.from({ length: 17 }, (_, index) => ({
        ...MODEL,
        id: `m-${index}`,
      })),
    ]) {
      expect(v.is(openAICompatibleModelsSchema, models)).toBe(false);
    }
  });
});
