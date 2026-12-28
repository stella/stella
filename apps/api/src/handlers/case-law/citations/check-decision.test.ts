import { panic, Result } from "better-result";
import { expect, test } from "bun:test";

import type { DecisionTypeKind } from "@stll/api-contract/case-law-decision-types";
import { readFailureBrand } from "@stll/errors";

import { citationCheckIncomplete } from "@/api/handlers/case-law/citations/check";
import { checkCitationDecision } from "@/api/handlers/case-law/citations/check-decision";
import type { DecisionModel } from "@/api/lib/workflow/decisions/decision-model";
import { createSystemOneClient } from "@/api/lib/workflow/decisions/system-one";
import { testUsageMetering } from "@/api/tests/helpers/model-analytics";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

/** The request a check of one decision sends to the model. */
const requestFor = async (decisionTypeKind: DecisionTypeKind | null) => {
  const requests: {
    questions: Record<string, { criteria: Record<string, unknown> }>;
    state: unknown;
  }[] = [];
  await checkCitationDecision({
    usageMetering: testUsageMetering(),
    orgAIConfig: null,
    claim: "The operator controls the data (C-131/12).",
    claimLanguage: "en",
    decision: {
      caseNumber: "C-131/12",
      court: "Court of Justice",
      country: "EU",
      decisionDate: "2014-05-13",
      decisionTypeKind,
      language: "en",
    },
    sources: [{ id: "p-1", text: "The operator is a controller." }],
    client: asTestRaw<DecisionModel>({
      provider: "typesafe",
      model: "jev-test",
      keySource: "byok",
      ask: async (request: (typeof requests)[number]) => {
        requests.push(request);
        return await Promise.resolve(
          Result.ok({
            model: "jev-test",
            answers: Object.fromEntries(
              Object.entries(request.questions).map(([id, { criteria }]) => {
                const choice =
                  Object.keys(criteria).at(0) ?? panic("No option offered");
                return [
                  id,
                  {
                    type: "choice",
                    choice,
                    probabilities: { [choice]: 0.99 },
                    confidence: 0.99,
                  },
                ];
              }),
            ),
            usage: { inputTokens: 1, outputTokens: 1 },
            latencyMs: 1,
          }),
        );
      },
    }),
  });
  expect(requests).toHaveLength(1);
  return {
    questions: JSON.stringify(requests.at(0)?.questions),
    state: requests.at(0)?.state,
  };
};

test("an opinion is judged as its own position, never as the court's", async () => {
  const { questions, state } = await requestFor("opinion");
  expect(state).toMatchObject({
    decision: { document: "opinion", kind: "opinion" },
  });
  expect(questions).toContain("Judge the opinion's own position");
  expect(questions).toContain("never the court's position");
  expect(questions).toContain("the opinion's treatment of `claim`");
  expect(questions).not.toContain("the court's own holding");
  expect(questions).not.toContain("The court says it itself");
});

test("a judgment is judged as the court's holding", async () => {
  const { questions, state } = await requestFor("judgment");
  expect(state).toMatchObject({
    decision: { document: "decision", kind: "judgment" },
  });
  expect(questions).toContain("Judge the court's own holding");
});

test("a text of an open kind is not called the court's", async () => {
  for (const kind of [null, "other"] as const) {
    const { questions, state } = await requestFor(kind);
    expect(state).toMatchObject({ decision: { document: "document" } });
    expect(questions).toContain("Judge what the document itself states");
    expect(questions).not.toMatch(/the court's/iu);
  }
});

test.each([
  { status: 401, reason: "provider_credentials_rejected" },
  { status: 500, reason: "provider_unavailable" },
] as const)(
  "a provider answering $status fails the check as $reason",
  async ({ status, reason }) => {
    const { result } = await checkCitationDecision({
      usageMetering: testUsageMetering(),
      orgAIConfig: null,
      claim: "The operator controls the data (C-131/12).",
      claimLanguage: "en",
      decision: {
        caseNumber: "C-131/12",
        court: "Court of Justice",
        country: "EU",
        decisionDate: "2014-05-13",
        decisionTypeKind: "judgment",
        language: "en",
      },
      sources: [{ id: "p-1", text: "The operator is a controller." }],
      client: {
        ...createSystemOneClient({
          apiKey: "key-test",
          fetcher: async () =>
            await Promise.resolve(new Response(null, { status })),
          sleep: async () => {
            await Promise.resolve();
          },
        }),
        keySource: "byok",
      },
    });
    const failureReason =
      result.type === "failed" && result.reason === "failed"
        ? result.failureReason
        : panic("Expected a failed check");
    const refusal = citationCheckIncomplete(failureReason);
    expect(readFailureBrand(refusal)?.reason).toBe(reason);
    // The caller's answer does not change with the reason.
    expect(refusal).toMatchObject({
      status: 502,
      code: "upstream_unavailable",
      message: "The citation check did not complete",
    });
  },
);
