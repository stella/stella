import { panic } from "better-result";
import path from "node:path";
import * as v from "valibot";

import { DECISION_BODY_UNAVAILABLE_REASON } from "@stll/api-contract/case-law-text-field";
import type { DecisionBodyUnavailableReason } from "@stll/api-contract/case-law-text-field";
import { sha256Hex } from "@stll/sha256/bun";

import { withCurrentDecisionFields } from "./body-resolution-ai-use";
import {
  withCurrentAppealReviews,
  withCurrentMcpAppealReviews,
} from "./body-resolution-appeal-reviews";
import { withCurrentWebViews } from "./body-resolution-full-reference";
import {
  canonicalOracleJson,
  oracleComparableSurface,
} from "./body-resolution-oracle-snapshot";
import type { BodyResolutionOracleRow } from "./body-resolution-oracle-worker";
import { BODY_RESOLUTION_REVIEW_CASES } from "./body-resolution-review-cases";

const phaseSchema = v.picklist(["stored", "hydrated"]);
const reviewFrameSchema = v.object({
  cell: v.pipe(v.number(), v.integer(), v.minValue(0)),
  phase: phaseSchema,
  scope: v.picklist([
    "mcp-exact",
    "mcp-additive",
    "preserve",
    "text-parity",
    "before-withdrawal",
  ]),
  output: v.unknown(),
  inputFulltext: v.optional(v.string()),
  mcpWithFields: v.unknown(),
});

type ReviewFrame = v.InferOutput<typeof reviewFrameSchema>;

export const REVIEW_REFERENCE_FILE = path.resolve(
  import.meta.dir,
  "../fixtures/body-resolution-reference/review-output-snapshot.json",
);
/** Pinned digest of `REVIEW_REFERENCE_FILE`; the recorder rewrites it. */
export const REVIEW_REFERENCE_SHA256 =
  "d39342978749341d445f63b9a2b0430ff32761f864e26baefac8b0f5aa67b04e";

/** The file's own form: each frame's fields by name, and every recorded value
 *  with its keys as they were written, so an unchanged frame keeps its bytes. */
export const encodeReviewReference = (frames: readonly ReviewFrame[]) =>
  `${JSON.stringify(
    frames.map((frame) =>
      Object.fromEntries(
        Object.entries(frame).toSorted(([a], [b]) => (a < b ? -1 : 1)),
      ),
    ),
  )}\n`;

/** The scopes whose recorded output is compared whole, its web views too. */
const isComparedWhole = ({ scope }: ReviewFrame): boolean =>
  scope === "preserve" || scope === "before-withdrawal";

/**
 * The review frames a re-record writes: the recorded ones, with nothing but
 * the web views taken from the current output, and those only where the oracle
 * compares them. Every response, mobile and MCP field stays an expectation.
 */
export const rerecordReviewFrames = (
  frames: readonly ReviewFrame[],
  currentOutputOf: (cell: number, phase: ReviewFrame["phase"]) => unknown,
): ReviewFrame[] =>
  frames.map((frame) =>
    isComparedWhole(frame)
      ? {
          ...frame,
          output: withCurrentWebViews(
            frame.output,
            currentOutputOf(frame.cell, frame.phase),
          ),
        }
      : frame,
  );

export const readBodyResolutionReviewReference = async () => {
  const bytes = await Bun.file(REVIEW_REFERENCE_FILE).bytes();
  if (sha256Hex(bytes) !== REVIEW_REFERENCE_SHA256) {
    panic(
      "Recorded body resolution review output changed without a capture update",
    );
  }
  const raw: unknown = JSON.parse(new TextDecoder().decode(bytes));
  const frames = v.parse(v.array(reviewFrameSchema), raw);
  const keyed = new Map(
    frames.map((frame) => [`${frame.cell}:${frame.phase}`, frame]),
  );
  if (keyed.size !== frames.length) {
    panic("Duplicate body resolution review frame");
  }
  return { frames, keyed };
};

const mcpItemFields = v.looseObject({
  data: v.looseObject({
    items: v.array(
      v.looseObject({
        decision: v.optional(
          v.looseObject({
            metadata: v.optional(v.unknown()),
            textFields: v.optional(v.unknown()),
          }),
        ),
      }),
    ),
  }),
});

const publisherFields = (value: unknown) =>
  v.parse(mcpItemFields, value).data.items.map(({ decision }) => ({
    metadata: decision?.metadata,
    textFields: decision?.textFields,
  }));

const mcpWithoutPublisherFields = (value: unknown) => {
  const full = v.parse(mcpItemFields, value);
  return {
    ...full,
    data: {
      ...full.data,
      items: full.data.items.map((item) => {
        if (item.decision === undefined) {
          return item;
        }
        const {
          metadata: _metadata,
          textFields: _textFields,
          ...decision
        } = item.decision;
        return { ...item, decision };
      }),
    },
  };
};

const mcpAdditiveIssues = (
  expected: ReviewFrame,
  actual: BodyResolutionOracleRow["result"]["stored"],
): string[] => {
  if (actual.status !== "read" || actual.mcp.withFields === null) {
    return ["mcp-included-fields"];
  }
  // Body availability is checked through the original no-include read.
  // Asking for additional fields should change only the publisher projection.
  const projected = actual.mcp.withFields;
  return canonicalOracleJson(mcpWithoutPublisherFields(projected)) ===
    canonicalOracleJson(actual.mcp.raw) &&
    canonicalOracleJson(publisherFields(projected)) ===
      canonicalOracleJson(publisherFields(expected.mcpWithFields))
    ? []
    : ["mcp-included-fields"];
};

const additiveReasonShape = (reason: DecisionBodyUnavailableReason) =>
  v.looseObject({
    rawResponse: v.looseObject({ bodyUnavailableReason: v.literal(reason) }),
    wireResponse: v.looseObject({ bodyUnavailableReason: v.literal(reason) }),
    mobile: v.looseObject({
      page: v.looseObject({ bodyUnavailableReason: v.literal(reason) }),
    }),
  });

/**
 * The recorded response predates the typed body reason. The current response
 * must carry `reason` on every surface and otherwise match the recording.
 */
const additiveReasonIssues = (
  expected: ReviewFrame,
  output: unknown,
  reason: DecisionBodyUnavailableReason,
  issue: string,
) => {
  const actual = v.safeParse(additiveReasonShape(reason), output);
  if (!actual.success) {
    return [issue];
  }
  const { rawResponse, wireResponse, mobile, ...rest } = actual.output;
  const { bodyUnavailableReason: _rawReason, ...raw } = rawResponse;
  const { bodyUnavailableReason: _wireReason, ...wire } = wireResponse;
  const { bodyUnavailableReason: _pageReason, ...page } = mobile.page;
  return canonicalOracleJson(
    oracleComparableSurface({
      ...rest,
      rawResponse: raw,
      wireResponse: wire,
      mobile: { ...mobile, page },
    }),
  ) === canonicalOracleJson(oracleComparableSurface(expected.output))
    ? []
    : [issue];
};

const textParityIssues = (
  expected: ReviewFrame,
  actual: BodyResolutionOracleRow["result"]["stored"],
) => {
  if (
    actual.status !== "read" ||
    actual.mobile === null ||
    actual.mcp.withFields === null
  ) {
    return ["supplemented-reader-unavailable"];
  }
  const baseline = v.parse(
    v.object({
      mobile: v.object({ page: v.object({ blocks: v.array(v.unknown()) }) }),
    }),
    expected.output,
  );
  const fulltext =
    expected.inputFulltext ?? panic("Missing recorded plaintext");
  const webText = actual.web.owners.filter(({ text }) => text === fulltext);
  const mobileText = actual.mobile.owners.filter(
    ({ text }) => text === fulltext,
  );
  const issues: string[] = [];
  if (webText.length !== 1 || mobileText.length !== 1) {
    issues.push("web-mobile-supplement-text");
  }
  const previous = baseline.mobile.page.blocks;
  if (
    actual.mobile.page.blocks.length !== previous.length + 1 ||
    canonicalOracleJson(actual.mobile.page.blocks.slice(0, previous.length)) !==
      canonicalOracleJson(previous)
  ) {
    issues.push("mobile-existing-blocks");
  }
  if (
    canonicalOracleJson(publisherFields(actual.mcp.withFields)) !==
    canonicalOracleJson(publisherFields(expected.mcpWithFields))
  ) {
    issues.push("mcp-publisher-fields");
  }
  return issues;
};

const reviewFrameIssues = (
  frame: ReviewFrame,
  actual: BodyResolutionOracleRow["result"]["stored"],
  withheldAfterPreparation: boolean,
): string[] => {
  const expected = {
    ...frame,
    output: withCurrentDecisionFields(withCurrentAppealReviews(frame.output)),
    mcpWithFields: withCurrentMcpAppealReviews(frame.mcpWithFields),
  };
  if (expected.scope === "text-parity") {
    return textParityIssues(expected, actual);
  }
  if (expected.scope === "mcp-additive") {
    return mcpAdditiveIssues(expected, actual);
  }
  const output = "fullOutput" in actual ? actual.fullOutput : null;
  const issues =
    expected.scope === "before-withdrawal"
      ? additiveReasonIssues(
          expected,
          output,
          DECISION_BODY_UNAVAILABLE_REASON.pending,
          "eligible-pending-state",
        )
      : [];
  if (expected.scope === "preserve" && withheldAfterPreparation) {
    // A response withheld after preparation keeps the prepared read's fields
    // and names the hold as its body reason: in the recording, the source's
    // terms took the text back.
    issues.push(
      ...additiveReasonIssues(
        expected,
        output,
        DECISION_BODY_UNAVAILABLE_REASON.withheld,
        "review-full-recorded-output",
      ),
    );
  } else if (
    expected.scope === "preserve" &&
    canonicalOracleJson(oracleComparableSurface(output)) !==
      canonicalOracleJson(oracleComparableSurface(expected.output))
  ) {
    issues.push("review-full-recorded-output");
  }
  const included = actual.status === "read" ? actual.mcp.withFields : null;
  if (
    canonicalOracleJson(included) !==
    canonicalOracleJson(expected.mcpWithFields)
  ) {
    issues.push("mcp-included-fields");
  }
  return issues;
};

export const compareBodyResolutionReviewRow = (
  reference: Awaited<ReturnType<typeof readBodyResolutionReviewReference>>,
  row: BodyResolutionOracleRow,
  cell: number,
): string[] =>
  (["stored", "hydrated"] as const).flatMap((phase) => {
    const frame = reference.keyed.get(`${cell}:${phase}`);
    return frame === undefined
      ? []
      : reviewFrameIssues(
          frame,
          row.result[phase],
          phase === "hydrated" &&
            BODY_RESOLUTION_REVIEW_CASES.some(
              (fixture) =>
                fixture.key === row.coordinates.key &&
                "withdrawal" in fixture &&
                fixture.withdrawal === "during-fetch",
            ),
        ).map((issue) => `${phase}:${issue}`);
  });
