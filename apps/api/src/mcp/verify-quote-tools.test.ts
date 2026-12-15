import { expect, test } from "bun:test";
import * as v from "valibot";

import { DECISION_READ_RESOLUTION } from "@stll/api-contract/case-law-decision-resolution";
import { noDecisionReviewFound } from "@stll/api-contract/case-law-reviews";
import type { DecisionTextIncompleteReason } from "@stll/api-contract/case-law-text-field";
import { DECISION_TEXT_INCOMPLETE_REASONS } from "@stll/api-contract/case-law-text-field";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";

import type { CANNOT_VERIFY_TEXT_STATES } from "@/api/handlers/case-law/decisions/quotes/verification";
import { status } from "@/api/http/status";
import { createSafeId } from "@/api/lib/branded-types";
import { readDecisionTextMetadata } from "@/api/lib/case-law/decision-text";
import { LIMITS } from "@/api/lib/limits";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { heldDecisionReadState } from "@/api/tests/helpers/held-decision-read";
import { mcpToolHandler } from "@/api/tests/helpers/mcp-tool-args";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

import type { ReadCaseLawDecisionSuccess } from "./public-law-handlers";
import {
  VERIFY_QUOTE_TOOL_SET,
  verifyQuoteArgsSchema,
  verifyQuoteOutputSchema,
} from "./verify-quote-tools";

const id = createSafeId<"caseLawDecision">();
const readOf = () =>
  ({
    id,
    documentPending: false,
    documentReadFailed: false,
    documentUnavailable: false,
    textWithheldReason: null,
    textIncompleteReason: null,
    hasDocument: true,
    resolution: { type: DECISION_READ_RESOLUTION.DIRECT },
    caseNumber: "1 Test 1/2026",
    caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
    court: "Nejvyšší soud",
    courtId: null,
    courtAbbreviation: "NS",
    courtTier: "supreme",
    country: "CZE",
    language: "cs",
    languageGroupKey: null,
    languageAlternates: [],
    decisionDate: null,
    decisionType: null,
    citationCount: 0,
    slug: null,
    ecli: null,
    identifiers: [
      { type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER, value: "1 Test 1/2026" },
    ],
    documentAst: null,
    projectionDigest: null,
    documentAstSource: null,
    fulltext: "Soud návrh zamítl pro opožděnost podání.",
    sections: null,
    sourceUrl: "https://example.test/decision",
    sourceAttributionUrl: "https://example.test/decision",
    bodySource: { textSource: "host" },
    documentUrl: "https://example.test/decision.pdf",
    ...readDecisionTextMetadata({}),
    headnote: readDecisionTextMetadata({}).textFields.headnote,
    createdAt: new Date("2026-01-01"),
    updatedAt: new Date("2026-01-01"),
    source: {
      id: createSafeId<"caseLawSource">(),
      name: "Test source",
      adapterKey: "sk-courts",
      allowsDerivedAi: true,
    },
    judges: [],
    citationsFrom: [],
    citationsTo: [],
    citationsNextCursor: null,
    caseFile: { items: [], nextCursor: null, limit: 50 },
    extractionWarnings: [],
    appealReviews: noDecisionReviewFound(),
    sourceLanguages: [],
  }) satisfies ReadCaseLawDecisionSuccess;

type ToolContext = AuthorizedMcpRequestContext;
type Dependencies = NonNullable<ToolContext["testDependencies"]>;
const call = async (
  read: Awaited<
    ReturnType<NonNullable<Dependencies["readGatedDecisionWithDocument"]>>
  >,
  text = "Soud návrh zamítl",
) => {
  let calls = 0;
  const testDependencies = {
    readsSharedPublicLawCorpus: () => false,
    readGatedDecisionWithDocument: async () => {
      calls += 1;
      return read;
    },
  } satisfies Dependencies;
  const response = await mcpToolHandler(
    VERIFY_QUOTE_TOOL_SET,
    "verify_quote",
  )({
    args: { decision_id: id, text },
    context: asTestRaw<ToolContext>({ testDependencies }),
  });
  expect(calls).toBe(1);
  if ("egress" in response) {
    throw new TypeError("Quote tool returns a typed data outcome");
  }
  if (response.status === "success") {
    return {
      ...response,
      data: v.parse(verifyQuoteOutputSchema, response.data),
    };
  }
  return response;
};

test("the real tool schema accepts quote requests and rejects malformed ids and empty ellipses", async () => {
  expect(
    v.safeParse(verifyQuoteArgsSchema, {
      decision_id: id,
      text: "Soud návrh zamítl",
    }).success,
  ).toBe(true);
  for (const args of [
    { decision_id: "invalid", text: "quote" },
    { decision_id: id, text: "[…]" },
  ]) {
    const response = await mcpToolHandler(
      VERIFY_QUOTE_TOOL_SET,
      "verify_quote",
    )({
      args,
      context: asTestRaw<ToolContext>({}),
    });
    expect(response).toMatchObject({
      status: "error",
      error: { code: "validation_error" },
    });
    if (
      !("egress" in response) &&
      response.status === "error" &&
      response.error.type === "structured"
    ) {
      expect(response.error.hint).toContain("verify_quote");
    }
  }
});

test("only an exact tool outcome verifies a quote; fuzzy exposes alterations", async () => {
  const exact = await call(readOf());
  expect(exact).toMatchObject({
    status: "success",
    data: { status: "exact", verified: true, textSource: "fulltext" },
  });
  const fuzzy = await call(
    readOf(),
    "Soud návrh přijal pro opožděnost podání.",
  );
  expect(fuzzy).toMatchObject({
    status: "success",
    data: { status: "fuzzy", verified: false },
  });
  if (fuzzy.status !== "success" || fuzzy.data.status !== "fuzzy") {
    return;
  }
  expect(
    fuzzy.data.segments
      .at(0)
      ?.closest?.differences.some(({ type }) => type === "added"),
  ).toBe(true);
  expect(
    exact.status === "success" &&
      exact.data.status === "exact" &&
      exact.data.segments.at(0)?.occurrences.at(0)?.paragraphs.at(0)?.position,
  ).toBe(1);
});

const LICENCE_HINT =
  "The source's terms keep this text from quote checks. Open the publisher document through read_case_law_decision.";
const RETRY_HINT =
  "The text could not be read or checked right now. Retry verify_quote with the same decision_id.";

// What a caller is told to do next for each text state. A decision that left
// the corpus has its own hint, pinned with the held reasons below.
const CANNOT_VERIFY_HINTS = {
  pending:
    "The text is not stored yet. Retry verify_quote later, or open the publisher document through read_case_law_decision.",
  unavailable:
    "This corpus holds no text for this decision. Open the publisher document through read_case_law_decision.",
  withheld: LICENCE_HINT,
  failed: RETRY_HINT,
  empty:
    "Use read_case_law_decision to inspect metadata and the publisher URL; no stored text can verify this quote.",
} as const satisfies Record<(typeof CANNOT_VERIFY_TEXT_STATES)[number], string>;

test("unreadable text never becomes a negative quote verdict", async () => {
  const base = readOf();
  for (const [read, textState] of [
    [{ ...base, documentPending: true, fulltext: null }, "pending"],
    [
      { ...base, documentPending: true, documentUrl: null, fulltext: null },
      "unavailable",
    ],
    [{ ...base, documentReadFailed: true, fulltext: null }, "failed"],
    [
      { ...base, source: { ...base.source, allowsDerivedAi: false } },
      "withheld",
    ],
    // What the completion check leaves of a text its terms keep back.
    [
      {
        ...base,
        source: { ...base.source, allowsDerivedAi: false },
        textWithheldReason: "source_licence",
        documentUnavailable: true,
        fulltext: null,
      },
      "withheld",
    ],
    // No text to keep back, whatever the licence says.
    [
      {
        ...base,
        source: { ...base.source, allowsDerivedAi: false },
        documentUnavailable: true,
        fulltext: null,
      },
      "unavailable",
    ],
    [{ ...base, fulltext: "" }, "empty"],
  ] as const) {
    expect(await call(read)).toMatchObject({
      status: "success",
      data: {
        status: "cannot_verify",
        verified: false,
        textState,
        hint: CANNOT_VERIFY_HINTS[textState],
      },
    });
  }
});

// Total over the reasons: a new one fails to compile until it has an answer.
// A decision that left the corpus is not pointed back to a read that would
// not find it.
const HELD_TEXT_ANSWERS = {
  not_published: {
    textState: "unavailable",
    hint: "This decision is not available from this corpus any more, so no stored text can verify this quote.",
  },
  redistribution_withheld: { textState: "withheld", hint: LICENCE_HINT },
  text_changed: { textState: "failed", hint: RETRY_HINT },
  gate_failed: { textState: "failed", hint: RETRY_HINT },
} as const satisfies Record<
  DecisionTextIncompleteReason,
  { textState: string; hint: string }
>;

test.each(DECISION_TEXT_INCOMPLETE_REASONS)(
  "a text the completion check held back for %s answers that reason, not the body state",
  async (reason) => {
    const base = readOf();
    const { allowsDerivedAi, ...held } = heldDecisionReadState(reason);
    expect(
      await call({
        ...base,
        ...held,
        source: { ...base.source, allowsDerivedAi },
      }),
    ).toMatchObject({
      status: "success",
      data: {
        status: "cannot_verify",
        verified: false,
        ...HELD_TEXT_ANSWERS[reason],
      },
    });
  },
);

test("unknown ids and backing read failures have distinct actionable error envelopes", async () => {
  expect(await call(null)).toMatchObject({
    status: "error",
    error: { code: "not_found" },
  });
  expect(
    await call(status(404, { message: "Decision not found" })),
  ).toMatchObject({ status: "error", error: { code: "not_found" } });
  expect(await call(status(400, { message: "Invalid cursor" }))).toMatchObject({
    status: "error",
    error: { code: "upstream_unavailable" },
  });
});

test("the advertised contract requires altered quotes to remain unconfirmed", () => {
  expect(VERIFY_QUOTE_TOOL_SET.definitions.at(0)?.description).toContain(
    "Report fuzzy as an altered quote, never confirmed",
  );
});

test("the advertised contract states the occurrence cap the output applies", () => {
  const description = VERIFY_QUOTE_TOOL_SET.definitions.at(0)?.description;
  expect(description).not.toContain("all occurrences");
  expect(description).toContain(
    `occurrenceCount and the first ${LIMITS.caseLawQuoteMaxOccurrences} occurrences`,
  );
});
