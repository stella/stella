import * as v from "valibot";

import { DECISION_BODY_UNAVAILABLE_REASON } from "@stll/api-contract/case-law-text-field";

import {
  type readFullOutputReference,
  recordedInCurrentForm,
} from "./body-resolution-full-reference";
import {
  canonicalOracleJson,
  oracleComparableSurface,
} from "./body-resolution-oracle-snapshot";
import type { BodyResolutionOracleRow } from "./body-resolution-oracle-worker";

const fields = v.looseObject({
  documentAst: v.unknown(),
  fulltext: v.nullable(v.string()),
  documentReadFailed: v.boolean(),
  bodyUnavailableReason: v.optional(
    v.nullable(v.enum(DECISION_BODY_UNAVAILABLE_REASON)),
  ),
});
const intended = v.object({
  kind: v.literal("read"),
  rawResponse: fields,
  wireResponse: fields,
  documentState: v.string(),
  web: v.array(
    v.object({
      html: v.string(),
      hydrated: v.boolean(),
      annotated: v.boolean(),
    }),
  ),
  mobile: v.object({
    page: v.object({
      blocks: v.array(v.unknown()),
      headnote: v.nullable(v.object({ text: v.string(), label: v.string() })),
      bodyUnavailableReason: v.optional(
        v.nullable(v.enum(DECISION_BODY_UNAVAILABLE_REASON)),
      ),
    }),
  }),
  mcp: v.looseObject({
    data: v.looseObject({
      items: v.array(
        v.looseObject({
          decision: v.looseObject({
            bodyUnavailableReason: v.optional(
              v.nullable(v.enum(DECISION_BODY_UNAVAILABLE_REASON)),
            ),
            text: v.optional(v.nullable(v.string())),
          }),
        }),
      ),
    }),
  }),
});

const withoutBodyProjection = (value: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(value).filter(
      ([key]) => key !== "documentAst" && key !== "bodyUnavailableReason",
    ),
  );

type IntendedOutputs = {
  actual: unknown;
  expected: unknown;
  phase: "stored" | "hydrated";
  /** The case itself: a text is stored and cannot be read right now. */
  storedTextUnreadable: boolean;
};

const compareIntendedOutputs = ({
  actual,
  expected,
  phase,
  storedTextUnreadable,
}: IntendedOutputs): string[] => {
  const issues: string[] = [];
  const parsed = v.safeParse(intended, oracleComparableSurface(actual));
  const before = v.parse(
    v.object({
      rawResponse: fields,
      wireResponse: fields,
      web: v.unknown(),
      mcp: v.unknown(),
    }),
    oracleComparableSurface(expected),
  );
  if (!parsed.success) {
    issues.push(`${phase}:intended-result-not-readable`);
    return issues;
  }
  const after = parsed.output;
  const hasText = (before.rawResponse.fulltext ?? "") !== "";
  // Both the reason and the flag follow the case, never one another: an answer
  // that is wrong in both would otherwise agree with itself.
  const missing = storedTextUnreadable
    ? DECISION_BODY_UNAVAILABLE_REASON.readFailed
    : DECISION_BODY_UNAVAILABLE_REASON.unavailable;
  const reason = hasText ? null : missing;
  if (
    after.rawResponse.documentAst !== null ||
    after.wireResponse.documentAst !== null
  ) {
    issues.push(`${phase}:empty-ast-not-normalized`);
  }
  if (
    after.rawResponse.bodyUnavailableReason !== reason ||
    after.wireResponse.bodyUnavailableReason !== reason ||
    after.mobile.page.bodyUnavailableReason !== reason ||
    after.documentState !== (hasText ? "available" : "unavailable")
  ) {
    issues.push(`${phase}:surface-availability-disagrees`);
  }
  for (const field of ["rawResponse", "wireResponse"] as const) {
    if (
      after[field].documentReadFailed !== (!hasText && storedTextUnreadable)
    ) {
      issues.push(`${phase}:read-failed-flag-disagrees-with-case`);
    }
    if (
      canonicalOracleJson(withoutBodyProjection(after[field])) !==
      canonicalOracleJson(withoutBodyProjection(before[field]))
    ) {
      issues.push(`${phase}:unrelated-response-field-changed`);
    }
  }
  if (hasText) {
    if (
      canonicalOracleJson(after.web) !== canonicalOracleJson(before.web) ||
      canonicalOracleJson(after.mcp) !== canonicalOracleJson(before.mcp)
    ) {
      issues.push(`${phase}:existing-plaintext-surface-changed`);
    }
    const mobileParagraph = v.object({
      runs: v.array(v.object({ text: v.string() })),
    });
    const mobileText = after.mobile.page.blocks
      .map((block) =>
        v
          .parse(mobileParagraph, block)
          .runs.map(({ text }) => text)
          .join(""),
      )
      .join("\n\n");
    if (mobileText !== before.rawResponse.fulltext) {
      issues.push(`${phase}:mobile-plaintext-changed`);
    }
  } else {
    if (
      after.mobile.page.blocks.length !== 0 ||
      after.mobile.page.headnote !== null
    ) {
      issues.push(`${phase}:invented-mobile-document-text`);
    }
    if (after.web.some(({ html }) => !html.includes(`<p>${missing}</p>`))) {
      issues.push(`${phase}:web-unavailable-reason-missing`);
    }
    const decision = after.mcp.data.items[0]?.decision;
    if (
      decision === undefined ||
      decision.bodyUnavailableReason !== reason ||
      (decision.text !== undefined &&
        decision.text !== null &&
        decision.text !== "")
    ) {
      issues.push(`${phase}:mcp-unavailable-reason-or-text`);
    }
  }
  return issues;
};

/** Full recorded bytes for preserved output; explicit additive checks for empty ASTs. */
export const compareFullOutputRow = (
  reference: Awaited<ReturnType<typeof readFullOutputReference>>,
  row: BodyResolutionOracleRow,
  cell: number,
): string[] => {
  const issues: string[] = [];
  const hydrationStarts = reference.hydrationStartsFor(cell);
  if (
    hydrationStarts !== undefined &&
    hydrationStarts !== row.result.replacements
  ) {
    issues.push("full-reference:hydration-start");
  }
  for (const phase of ["stored", "hydrated"] as const) {
    const current = row.result[phase];
    const withheld =
      "supplementDiagnostic" in current &&
      current.supplementDiagnostic !== null;
    if (!reference.has(cell, phase)) {
      if (withheld) {
        issues.push(`${phase}:missing-recorded-withheld-output`);
      }
      continue;
    }
    const expected = reference.require(cell, phase, row.inputReceipt.id);
    if (!("fullOutput" in current) || current.fullOutput === null) {
      issues.push(`${phase}:missing-full-surface-capture`);
      continue;
    }
    const actual = current.fullOutput;
    const recorded = recordedInCurrentForm(expected.value);
    if (expected.scope === "preserve" || withheld) {
      if (
        canonicalOracleJson(oracleComparableSurface(actual)) !==
        canonicalOracleJson(oracleComparableSurface(recorded))
      ) {
        issues.push(`${phase}:full-recorded-output`);
      }
      continue;
    }
    issues.push(
      ...compareIntendedOutputs({
        actual,
        expected: recorded,
        phase,
        storedTextUnreadable: row.coordinates.plaintext === "unreadable",
      }),
    );
  }
  return issues;
};
