import type { ModelMessage } from "@tanstack/ai";
/**
 * Grading a position whose standard is a reference document.
 *
 * A position carries the passages it was derived from, so the call sends the
 * target document once and the pinned passages inline. A playbook saved out of
 * such a run therefore grades the next deal without reading the original
 * reference again.
 *
 * The model classifies and locates; it never chooses the kind of difference
 * and it never chooses the edit. The position's `termKind` fixes the delta
 * kind, so a position about a number is answered with that number or with
 * nothing structural at all — never with a rewritten clause. The model returns
 * an assessment (mapped to the one verdict vocabulary), the values it located,
 * and, for a quantity, only which direction of that quantity favours the side
 * the drafter acts for — the impact itself is arithmetic
 * (`deriveParameterImpact`).
 */
import { panic, Result } from "better-result";
import * as v from "valibot";

import type { AIRequestServiceTier, OrgAIConfig } from "@/api/lib/ai-config";
import { resolveCaching } from "@/api/lib/ai-config";
import {
  type AIUsageMetering,
  createTanStackAIAnalyticsCallbacks,
} from "@/api/lib/analytics/tanstack-ai";
import type { SafeId } from "@/api/lib/branded-types";
import type { ManagedAIResidency } from "@/api/lib/chat/ai-data-policy";
import {
  perspectivePartyPhrase,
  REFERENCE_CONSENSUS_VALUES,
  REFERENCE_IMPACTS,
} from "@/api/lib/document-review/contract";
import type {
  ReferenceConsensus,
  ReferenceImpact,
  ReviewPerspective,
} from "@/api/lib/document-review/contract";
import {
  buildRepairMessage,
  findGradingViolations,
  mergeRepairedFindings,
} from "@/api/lib/document-review/reference-grade-repair";
import type { PinnedReferencePassage } from "@/api/lib/document-review/reference-passages";
import {
  deriveParameterImpact,
  EXPECTED_DELTA_KIND,
  LANGUAGE_DELTA,
  PARAMETER_DIRECTIONS,
} from "@/api/lib/document-review/review-delta";
import type {
  DeltaEnumerationItem,
  DeltaValue,
  ReviewDelta,
} from "@/api/lib/document-review/review-delta";
import {
  buildReviewDocumentParts,
  fitReviewDocuments,
  reviewDocumentsScopeKey,
} from "@/api/lib/document-review/review-document-messages";
import type { DocxFolioCitation } from "@/api/lib/document-review/review-extract";
import {
  languageDisplayName,
  reviewerLanguageLine,
} from "@/api/lib/document-review/target-language";
import type { ReviewTargetLanguage } from "@/api/lib/document-review/target-language";
import { WorkflowIntegrationError } from "@/api/lib/errors/tagged-errors";
import { buildGroundedReviewFix } from "@/api/lib/grounded-review-fix";
import type { GroundedReviewFix } from "@/api/lib/grounded-review-fix";
import type { ModelDispatchAdmission } from "@/api/lib/rate-limit/model-dispatch-admission";
import { brandPersistedFieldId } from "@/api/lib/safe-id-boundaries";
import { generateTanStackObjectForTask } from "@/api/lib/tanstack-ai-generate";
import type { PreparedDocxFile } from "@/api/lib/workflow/generate-batch";
import type { PositionTermKind } from "@/api/lib/workflow/playbook-positions";
import { requestBudgetBytesForTask } from "@/api/lib/workflow/request-budget";
import type { VerdictTier } from "@/api/lib/workflow/verdict-tiers";

const REFERENCE_GRADE_TIMEOUT_MS = 120_000;
/** The task every grading call dispatches on, and the one a run records. */
export const REFERENCE_GRADE_TASK = "pdf";
const MAX_VERIFIED_CITATIONS_PER_FINDING = 8;
/** Positions per model call. The target document dominates the prompt and is
 *  cached, so several term-level positions per call amortise it without
 *  letting one failure take the whole run's grading with it, and without a
 *  batch so wide the model starts skipping answers. */
export const REFERENCE_GRADE_BATCH_SIZE = 6;

/**
 * How the target document handles a position, relative to the standard. The
 * model's own vocabulary; it never reaches the database, which stores the
 * verdict this maps to.
 */
export const REFERENCE_ASSESSMENTS = [
  "aligned",
  "different",
  "missing-from-target",
  "additional-in-target",
  "deal-specific",
  "not-comparable",
] as const;
export type ReferenceAssessment = (typeof REFERENCE_ASSESSMENTS)[number];

/**
 * One judgment vocabulary for every finding. A reference comparison and a tier
 * match answer the same question, so the comparison's answer is expressed as a
 * verdict here rather than persisted as a second vocabulary.
 */
export const ASSESSMENT_VERDICTS = {
  aligned: "compliant",
  different: "deviation",
  "missing-from-target": "missing",
  "additional-in-target": "additional",
  "deal-specific": "not-applicable",
  "not-comparable": "not-applicable",
} as const satisfies Record<ReferenceAssessment, VerdictTier>;

// ── Model output ──────────────────────────────────────
// Flat rather than a discriminated union: the schema is handed to the provider
// as JSON Schema, and a variant is the shape providers honour least reliably.
// `normalizeDelta` narrows it into the typed `ReviewDelta`.

const rawDeltaValueSchema = v.strictObject({
  /** The term exactly as the block states it, so a fix can locate it. */
  text: v.string(),
  value: v.nullable(v.number()),
  unit: v.nullable(v.string()),
  blockId: v.string(),
});

// No `kind`: the position already says what kind of term it is, and grading
// answering with a different one is exactly the drift this removes.
const rawDeltaSchema = v.strictObject({
  targetValue: v.nullable(rawDeltaValueSchema),
  standardValue: v.nullable(rawDeltaValueSchema),
  items: v.array(
    v.strictObject({
      label: v.string(),
      inTarget: v.boolean(),
      inStandard: v.boolean(),
      blockId: v.nullable(v.string()),
    }),
  ),
  term: v.string(),
  inTarget: v.boolean(),
  inStandard: v.boolean(),
});

const rawFindingSchema = v.strictObject({
  positionId: v.string(),
  assessment: v.picklist(REFERENCE_ASSESSMENTS),
  consensus: v.picklist(REFERENCE_CONSENSUS_VALUES),
  rationale: v.string(),
  /** One instruction for the drafter; empty when nothing should change. */
  recommendation: v.string(),
  impact: v.picklist(REFERENCE_IMPACTS),
  direction: v.picklist(PARAMETER_DIRECTIONS),
  delta: rawDeltaSchema,
  proposedText: v.nullable(v.string()),
  /** The one target block proposedText replaces; null when it is not one. */
  replacedBlockId: v.nullable(v.string()),
  /** Model-owned array; cardinality is normalized below because providers do
   *  not reliably honour JSON Schema array limits. */
  targetCitations: v.array(v.strictObject({ blockId: v.string() })),
});

export const referenceGradeSchema = v.strictObject({
  findings: v.array(rawFindingSchema),
});

type RawFinding = v.InferOutput<typeof rawFindingSchema>;

// ── Result ────────────────────────────────────────────

/** Everything reference grading decides about one position. The caller folds
 *  it into the single `ReviewFinding` shape. */
export type ReferenceGrading = {
  verdict: VerdictTier;
  delta: ReviewDelta;
  consensus: ReferenceConsensus;
  impact: ReferenceImpact;
  explanation:
    { type: "comparison"; text: string } | { type: "insufficient-evidence" };
  recommendation: string | null;
  citations: DocxFolioCitation[];
  referenceCitations: {
    fileFieldId: SafeId<"field">;
    passages: { id: string; blockId: string }[];
  }[];
  fix: GroundedReviewFix | null;
};

/** A graded position with a reference standard, as this module reads it. */
export type ReferenceStandardPosition = {
  sourceId: string;
  issue: string;
  /** The shape of the term, and so the only delta kind grading may answer
   *  with. */
  termKind: PositionTermKind;
  guidance?: string | undefined;
  passages: readonly PinnedReferencePassage[];
};

// ── Normalization ─────────────────────────────────────

type BlockLookup = ReadonlyMap<string, string>;

const citationFor = (
  blockId: string,
  blocks: BlockLookup,
): DocxFolioCitation | null => {
  const text = blocks.get(blockId);
  return text === undefined ? null : { blockId, text };
};

type StrippedProse = { text: string; blockIds: string[] };

const escapeRegExp = (value: string): string =>
  value.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/**
 * Remove block-id markers from prose the reader sees, keeping the ids so a
 * block the model named only there still becomes a citation.
 *
 * The model writes a marker in whichever shape it likes: `[373A0010]`,
 * `(block 373A0010)`, `[block 373A0010]`, or a bare `block 373A0010`. Only
 * ids the input actually supplied are markers, so the pattern is built from
 * them; any other bracketed token is the document's own drafting ("[●]",
 * "[12 (twelve) months]") and stays.
 */
const stripBlockIdMarkers = (
  prose: string,
  knownBlockIds: ReadonlySet<string>,
): StrippedProse => {
  const blockIds: string[] = [];
  if (knownBlockIds.size === 0) {
    return { text: prose.trim(), blockIds };
  }
  const ids = Array.from(knownBlockIds, escapeRegExp).join("|");
  // Ids match exactly as supplied: a citation is looked up by that string.
  const pattern = new RegExp(
    `\\s*(?:[\\[(]\\s*(?:[Bb]lock\\s+)?(${ids})\\s*[\\])]|\\b[Bb]lock\\s+(${ids})\\b)`,
    "gu",
  );
  const text = prose
    .replaceAll(pattern, (_marker, wrapped?: string, bare?: string) => {
      const blockId = wrapped ?? bare;
      if (blockId !== undefined) {
        blockIds.push(blockId);
      }
      return "";
    })
    // The lookbehind pins each match to the start of its run of spaces, so a
    // long run is scanned once instead of once per offset inside it.
    .replaceAll(/(?<![ \t])[ \t]+([.,;:])/gu, "$1")
    .replaceAll(/[ \t]{2,}/gu, " ")
    .trim();
  return { text, blockIds };
};

const verifiedTargetCitations = (
  raw: readonly { blockId: string }[],
  blocks: BlockLookup,
): DocxFolioCitation[] => {
  const seen = new Set<string>();
  const verified: DocxFolioCitation[] = [];
  for (const { blockId } of raw) {
    if (seen.has(blockId)) {
      continue;
    }
    const citation = citationFor(blockId, blocks);
    if (citation === null) {
      continue;
    }
    seen.add(blockId);
    verified.push(citation);
    if (verified.length === MAX_VERIFIED_CITATIONS_PER_FINDING) {
      break;
    }
  }
  return verified;
};

const deltaValue = (
  raw: {
    text: string;
    value: number | null;
    unit: string | null;
    blockId: string;
  },
  blocks: BlockLookup,
): DeltaValue | null => {
  const citation = citationFor(raw.blockId, blocks);
  const text = raw.text.trim();
  if (citation === null || text.length === 0) {
    return null;
  }
  return { text, value: raw.value, unit: raw.unit?.trim() || null, citation };
};

/**
 * Narrow the flat model answer into the typed delta, keeping only what the
 * documents actually support.
 *
 * The kind comes from the position, not from the answer: a position about a
 * number is answered with that number or with `language`, never with an
 * enumeration or a rewrite. `language` is the one degradation, and it is the
 * weakest claim there is — the difference is still real, it is just no longer
 * a term the engine can point at.
 */
const normalizeDelta = (
  raw: RawFinding["delta"],
  termKind: PositionTermKind,
  targetBlocks: BlockLookup,
  standardBlocks: BlockLookup,
): ReviewDelta => {
  switch (termKind) {
    case "parameter": {
      const target =
        raw.targetValue === null
          ? null
          : deltaValue(raw.targetValue, targetBlocks);
      const standard =
        raw.standardValue === null
          ? null
          : deltaValue(raw.standardValue, standardBlocks);
      return target === null && standard === null
        ? LANGUAGE_DELTA
        : { kind: "parameter", target, standard };
    }
    case "enumeration": {
      const items: DeltaEnumerationItem[] = [];
      for (const item of raw.items) {
        const label = item.label.trim();
        if (label.length === 0) {
          continue;
        }
        items.push({
          label,
          inTarget: item.inTarget,
          inStandard: item.inStandard,
          citation:
            item.blockId === null
              ? null
              : citationFor(item.blockId, targetBlocks),
        });
      }
      return items.length === 0
        ? LANGUAGE_DELTA
        : { kind: "enumeration", items };
    }
    case "presence": {
      const term = raw.term.trim();
      return term.length === 0
        ? LANGUAGE_DELTA
        : {
            kind: "presence",
            term,
            inTarget: raw.inTarget,
            inStandard: raw.inStandard,
          };
    }
    case "language":
      return LANGUAGE_DELTA;
    default:
      termKind satisfies never;
      return panic(`Unhandled term kind: ${String(termKind)}`);
  }
};

/**
 * Whether this conclusion may become an executable edit at all.
 *
 * A verdict that asserts nothing about a difference — the target is aligned,
 * or the clause was not comparable in the first place — has nothing to apply,
 * and applying the standard's wording over a clause that serves a different
 * function is the whole-block rewrite this pipeline exists to avoid.
 */
const VERDICT_IS_ACTIONABLE = {
  compliant: false,
  fallback: true,
  deviation: true,
  missing: true,
  additional: true,
  "not-applicable": false,
} as const satisfies Record<VerdictTier, boolean>;

/**
 * A position edits the term it is about, and only that term: a parameter
 * replaces a phrase, a limb or a defined term is inserted, and only a wording
 * standard replaces a whole block.
 *
 * So a delta that degraded to `language` because the term could not be located
 * gets no fix at all unless the position was about wording in the first place.
 * Otherwise a number nobody could find, or a limb nobody could name, would
 * come back as a rewrite of the clause it was supposed to be in — which is the
 * one edit this pipeline exists to make impossible.
 */
const referenceFix = ({
  delta,
  termKind,
  verdict,
  raw,
  citations,
  targetParagraphHashes,
  targetLanguage,
}: {
  delta: ReviewDelta;
  termKind: PositionTermKind;
  verdict: VerdictTier;
  raw: RawFinding;
  citations: readonly DocxFolioCitation[];
  targetParagraphHashes: ReadonlyMap<string, string>;
  targetLanguage: ReviewTargetLanguage;
}): GroundedReviewFix | null => {
  if (!VERDICT_IS_ACTIONABLE[verdict]) {
    return null;
  }
  if (delta.kind !== EXPECTED_DELTA_KIND[termKind]) {
    return null;
  }
  return buildGroundedReviewFix({
    delta,
    proposedText: raw.proposedText,
    supportingEvidenceVerified: true,
    targetAnchors: citations.map((citation) => ({
      ...citation,
      blockContentHash: targetParagraphHashes.get(citation.blockId) ?? null,
    })),
    deviatingBlockId: raw.replacedBlockId,
    targetLanguage,
  });
};

/**
 * The delta as stored: the standard side keeps its term and its passage's
 * block id, and the passage text resolves by id through the passages
 * endpoint, like `referenceCitations`. The full block is only needed while
 * grading, to build the fix.
 */
const storedReferenceDelta = (delta: ReviewDelta): ReviewDelta =>
  delta.kind === "parameter" && delta.standard !== null
    ? {
        kind: "parameter",
        target: delta.target,
        standard: {
          text: delta.standard.text,
          value: delta.standard.value,
          unit: delta.standard.unit,
          citation: { blockId: delta.standard.citation.blockId, text: "" },
        },
      }
    : delta;

/**
 * Whether the conclusion rests on something the documents actually say. A
 * position's passages are pinned and verified when it is created, so only the
 * target side has to be proven here; `not-comparable` asserts by name that it
 * has no grounding at all.
 */
const isGrounded = (
  assessment: ReferenceAssessment,
  hasTargetCitation: boolean,
): boolean => {
  switch (assessment) {
    case "aligned":
    case "different":
    case "additional-in-target":
    case "deal-specific":
      return hasTargetCitation;
    // The evidence for an omission is the standard, not the document that
    // omits it; the target has nothing to quote.
    case "missing-from-target":
      return true;
    case "not-comparable":
      return false;
    default:
      assessment satisfies never;
      return panic(`Unhandled assessment: ${String(assessment)}`);
  }
};

const normalizeConsensus = (
  consensus: ReferenceConsensus,
  sourceCount: number,
): ReferenceConsensus => {
  if (sourceCount <= 1) {
    return "single";
  }
  switch (consensus) {
    case "mixed":
      return "mixed";
    case "consistent":
    case "single":
      return "consistent";
    default:
      consensus satisfies never;
      return panic(`Unhandled consensus: ${String(consensus)}`);
  }
};

/** The position's own passages, grouped by the document they came from. This
 *  is the standard by construction, so it does not depend on what the model
 *  chose to cite back. */
export const referencePassageCitations = (
  passages: readonly PinnedReferencePassage[],
): ReferenceGrading["referenceCitations"] => {
  const byFileFieldId = new Map<string, { id: string; blockId: string }[]>();
  for (const passage of passages) {
    const cited = byFileFieldId.get(passage.fileFieldId);
    const citation = { id: passage.id, blockId: passage.blockId };
    if (cited === undefined) {
      byFileFieldId.set(passage.fileFieldId, [citation]);
    } else {
      cited.push(citation);
    }
  }
  return [...byFileFieldId].map(([fileFieldId, cited]) => ({
    fileFieldId: brandPersistedFieldId(fileFieldId),
    passages: cited,
  }));
};

/** The judgment for a position the model answered without grounding: its
 *  conclusion cites nothing in the target, so the documents gave it nothing to
 *  compare. A failed or skipped grading is not this; the caller flags it. */
export const insufficientEvidenceGrading = (
  position: ReferenceStandardPosition,
): ReferenceGrading => ({
  verdict: ASSESSMENT_VERDICTS["not-comparable"],
  delta: LANGUAGE_DELTA,
  consensus: normalizeConsensus(
    "single",
    new Set(position.passages.map((passage) => passage.fileFieldId)).size,
  ),
  impact: "unknown",
  explanation: { type: "insufficient-evidence" },
  recommendation: null,
  citations: [],
  referenceCitations: referencePassageCitations(position.passages),
  fix: null,
});

/** A quantity's impact is arithmetic; every other kind is the model's to
 *  report, and no named side means no direction at all. */
const referenceImpact = ({
  delta,
  raw,
  perspective,
}: {
  delta: ReviewDelta;
  raw: RawFinding;
  perspective: ReviewPerspective;
}): ReferenceImpact => {
  if (delta.kind === "parameter") {
    return deriveParameterImpact({
      direction: raw.direction,
      delta,
      perspective,
    });
  }
  return perspective.type === "neutral" ? "unknown" : raw.impact;
};

type NormalizeArgs = {
  raw: RawFinding;
  position: ReferenceStandardPosition;
  targetBlocks: BlockLookup;
  /** From the reading `targetBlocks` holds; see `PreparedDocxFile`. */
  targetParagraphHashes: ReadonlyMap<string, string>;
  perspective: ReviewPerspective;
  targetLanguage: ReviewTargetLanguage;
};

export const normalizeReferenceGrading = ({
  raw,
  position,
  targetBlocks,
  targetParagraphHashes,
  perspective,
  targetLanguage,
}: NormalizeArgs): ReferenceGrading => {
  // The model is told to cite in `targetCitations`, but it also writes block
  // ids into its prose ("… at the Purchase Price. [373A0010]"). Prose is read
  // by people, in the panel, the memo and the chat draft, so the markers come
  // out; a target block named only there still counts as a citation.
  const standardBlockIds = new Set(
    position.passages.map((passage) => passage.blockId),
  );
  const knownBlockIds = new Set([...targetBlocks.keys(), ...standardBlockIds]);
  const rationaleProse = stripBlockIdMarkers(raw.rationale, knownBlockIds);
  const recommendationProse = stripBlockIdMarkers(
    raw.recommendation,
    knownBlockIds,
  );
  // Block ids are document-local, so a marker the standard also carries names
  // no side: it comes out of the prose but never grounds the finding. Only
  // `targetCitations`, where the model states which document it means, may
  // carry an id both documents use.
  const proseCitations = [
    ...rationaleProse.blockIds,
    ...recommendationProse.blockIds,
  ]
    .filter((blockId) => !standardBlockIds.has(blockId))
    .map((blockId) => ({ blockId }));
  const citations = verifiedTargetCitations(
    [...raw.targetCitations, ...proseCitations],
    targetBlocks,
  );
  const grounded = isGrounded(raw.assessment, citations.length > 0);
  if (!grounded) {
    return insufficientEvidenceGrading(position);
  }

  const standardBlocks = new Map(
    position.passages.map((passage) => [passage.blockId, passage.text]),
  );
  const delta = normalizeDelta(
    raw.delta,
    position.termKind,
    targetBlocks,
    standardBlocks,
  );
  const impact = referenceImpact({ delta, raw, perspective });
  const recommendation = recommendationProse.text;
  const verdict = ASSESSMENT_VERDICTS[raw.assessment];
  const fix = referenceFix({
    delta,
    termKind: position.termKind,
    verdict,
    raw,
    citations,
    targetParagraphHashes,
    targetLanguage,
  });

  return {
    verdict,
    delta: storedReferenceDelta(delta),
    consensus: normalizeConsensus(
      raw.consensus,
      new Set(position.passages.map((passage) => passage.fileFieldId)).size,
    ),
    impact,
    explanation: { type: "comparison", text: rationaleProse.text },
    recommendation: recommendation.length > 0 ? recommendation : null,
    citations,
    referenceCitations: referencePassageCitations(position.passages),
    fix,
  };
};

// ── The call ──────────────────────────────────────────

const SYSTEM_PROMPT = `You compare one target legal document against a standard, one term at a time.

Each position names one term, says what KIND of term it is, and gives the passages that define the standard for it. Those passages come from a document someone already negotiated: an example, not policy and not proof of market practice. Never call the target compliant, non-compliant, standard, or non-standard. Compare substantive drafting only.

Answer every supplied position exactly once, preserving its positionId. Classify the target as aligned, different, missing-from-target, additional-in-target, deal-specific, or not-comparable. Prefer deal-specific or not-comparable over a strained comparison: when the target's clause serves a different function from the standard's, say so in rationale rather than treating it as a deviation. Set consensus to mixed when the standard's own passages materially disagree.

Cite only exact block IDs supplied in the input; target citations must be blocks of the target document, and any standard block ID must be one of that position's passages. Block IDs belong in targetCitations, replacedBlockId and delta fields only; never write one inside rationale or recommendation, which a person reads. Write rationale and recommendation in each position's reviewer language. Refer to the target and the standard in that language, never by source keys or position IDs. rationale states what each side does with the term and how they differ. recommendation is one imperative sentence, or empty when nothing should change.

Fill only the delta fields the position's termKind needs; leave the rest null, empty or false:
- parameter: targetValue and standardValue. text is the term exactly as that side's block writes it, character for character, including any words in brackets ("12 (twelve) months", "EUR 1,000,000"); value is its number, unit its unit ("months", "EUR", "%"); blockId is the block stating it. Null on a side that states no such term. Do not paraphrase text — it is matched against the block.
- enumeration: items, one entry per limb, with inTarget, inStandard, and the target's blockId when the target has that limb.
- presence: term, inTarget, inStandard.
- language: nothing else.

direction applies to a parameter only: whether a HIGHER or a LOWER value of that quantity favours the side the drafter acts for, or unknown. Do not judge who benefits; the direction plus the numbers decide that.

impact applies to the other kinds: unfavourable when the target leaves the drafter's side worse off than the standard does, favourable when better off, neutral when it makes no difference, unknown when no side was named.

proposedText is wording taken from or grounded in the standard's passages, and only when they directly support a concrete edit; otherwise null. It is written in the language of the target document: a standard in another language is carried over in meaning, never quoted. It is ignored for a parameter, where the term itself is replaced, and it must be null when the clauses are not comparable.

replacedBlockId applies only to a language position whose targetCitations list more than one block; otherwise null. It is the blockId, also listed in targetCitations, of the one target block that proposedText should replace in full. Null unless exactly one block states the departing term, and replacing it would neither delete an unrelated term nor repeat or contradict what the other cited blocks say. Never choose a heading.`;

const NEUTRAL_PERSPECTIVE_LINE = "No side is named; report impact as unknown.";

const perspectiveLine = (perspective: ReviewPerspective): string => {
  switch (perspective.type) {
    case "party":
      return `The drafter acts for ${perspectivePartyPhrase(perspective)}, a party to the target. The standard's passages may name that side differently; judge for the side that plays the same role.`;
    case "neutral":
      return NEUTRAL_PERSPECTIVE_LINE;
    default:
      perspective satisfies never;
      return panic(`Unhandled perspective: ${String(perspective)}`);
  }
};

const targetLanguageLine = (targetLanguage: ReviewTargetLanguage): string =>
  targetLanguage === null
    ? "Write proposedText in the language the target document is written in."
    : `The target document is written in ${languageDisplayName(targetLanguage)}; write proposedText in ${languageDisplayName(targetLanguage)}.`;

/** The positions region: what changes between calls, so it is placed after the
 *  cached target document rather than before it. */
const buildPositionsPart = ({
  positions,
  perspective,
  targetLanguage,
}: {
  positions: readonly ReferenceStandardPosition[];
  perspective: ReviewPerspective;
  targetLanguage: ReviewTargetLanguage;
}): string => {
  const guide = positions
    .map((position) => {
      const passages = position.passages
        .map(
          (passage) =>
            `    - blockId=${passage.blockId}\n      text=${passage.text}`,
        )
        .join("\n");
      const guidance =
        position.guidance === undefined || position.guidance.length === 0
          ? ""
          : `\n  reviewer guidance=${position.guidance}`;
      const language = reviewerLanguageLine({
        guidance: position.guidance,
        standard: position.issue,
      });
      return `- positionId=${position.sourceId}\n  ${language}\n  termKind=${position.termKind}\n  issue=${position.issue}${guidance}\n  standard passages:\n${passages}`;
    })
    .join("\n");
  return `${perspectiveLine(perspective)}\n${targetLanguageLine(targetLanguage)}\n\nPositions:\n${guide}`;
};

export type GradeReferencePositionsArgs = {
  positions: readonly ReferenceStandardPosition[];
  target: PreparedDocxFile;
  targetLanguage: ReviewTargetLanguage;
  perspective: ReviewPerspective;
  targetEntityVersionId: SafeId<"entityVersion">;
  referenceEntityVersionIds: readonly SafeId<"entityVersion">[];
  organizationId: SafeId<"organization">;
  admission: ModelDispatchAdmission;
  workspaceId: SafeId<"workspace">;
  orgAIConfig: OrgAIConfig | null;
  managedAIResidency: ManagedAIResidency;
  promptCachingEnabled: boolean;
  serviceTier: AIRequestServiceTier;
  usageMetering: AIUsageMetering;
  abortSignal: AbortSignal;
  /** External model-dispatch boundary; supplied by focused integration tests. */
  generateObjectForTask?: typeof generateTanStackObjectForTask | undefined;
};

/** Grade one batch of reference-standard positions. Keyed by `sourceId`; a
 *  position the model skipped is simply absent, and the caller decides what an
 *  absent answer means. */
export const gradeReferencePositions = async ({
  positions,
  target,
  targetLanguage,
  perspective,
  targetEntityVersionId,
  referenceEntityVersionIds,
  organizationId,
  admission,
  workspaceId,
  orgAIConfig,
  managedAIResidency,
  promptCachingEnabled,
  serviceTier,
  usageMetering,
  abortSignal,
  generateObjectForTask = generateTanStackObjectForTask,
}: GradeReferencePositionsArgs): Promise<
  Result<Map<string, ReferenceGrading>, WorkflowIntegrationError>
> => {
  const fitted = fitReviewDocuments({
    target,
    references: [],
    budgetBytes: requestBudgetBytesForTask(REFERENCE_GRADE_TASK, orgAIConfig, {
      dataClass: "customer",
      organizationId,
      modelTier: admission.modelTier,
    }),
  });
  if (Result.isError(fitted)) {
    return Result.err(fitted.error);
  }

  const caching = resolveCaching({
    promptCachingEnabled,
    task: REFERENCE_GRADE_TASK,
    scopeKey: reviewDocumentsScopeKey(
      targetEntityVersionId,
      referenceEntityVersionIds,
    ),
  });
  const aiAnalytics = createTanStackAIAnalyticsCallbacks({
    dataClass: "customer",
    feature: "document-review.references",
    modelTask: REFERENCE_GRADE_TASK,
    orgAIConfig,
    modelTier: admission.modelTier,
    properties: {
      file_count: 1,
      organization_id: organizationId,
      workspace_id: workspaceId,
    },
    traceId: Bun.randomUUIDv7(),
    usageMetering,
  });

  const request: ModelMessage = {
    role: "user",
    content: [
      ...buildReviewDocumentParts({
        target: fitted.value.target,
        references: [],
        caching,
      }),
      {
        type: "text",
        content: buildPositionsPart({ positions, perspective, targetLanguage }),
      },
    ],
  };
  const generate = async (messages: ModelMessage[]) =>
    await generateObjectForTask({
      userId: admission.userId,
      dataClass: "customer",
      task: REFERENCE_GRADE_TASK,
      orgAIConfig,
      managedAIResidency,
      organizationId,
      admission,
      analytics: aiAnalytics,
      caching,
      serviceTier,
      tenantWorkspaceIds: [workspaceId],
      system: SYSTEM_PROMPT,
      messages,
      abortSignal,
      deadlineMs: REFERENCE_GRADE_TIMEOUT_MS,
      outputSchema: referenceGradeSchema,
    });

  return await Result.tryPromise({
    try: async () => {
      const targetBlocks = new Map(
        target.blocks.map((block) => [block.id, block.text]),
      );
      const output = await generate([request]);

      // One repair round for the answers the documents contradict: the batch
      // is shown back with those answers named, and only they are re-asked.
      // The documents region is byte-identical, so the second call reads it
      // from the prompt cache.
      const violations = findGradingViolations({
        positions,
        findings: output.findings,
        targetBlocks,
        targetLanguage,
      });
      const findings =
        violations.length === 0
          ? output.findings
          : mergeRepairedFindings({
              findings: output.findings,
              repaired: (
                await generate([
                  request,
                  { role: "assistant", content: JSON.stringify(output) },
                  { role: "user", content: buildRepairMessage(violations) },
                ])
              ).findings,
              violations,
            });

      const positionById = new Map(
        positions.map((position) => [position.sourceId, position]),
      );
      const graded = new Map<string, ReferenceGrading>();
      for (const raw of findings) {
        const position = positionById.get(raw.positionId);
        if (position === undefined || graded.has(raw.positionId)) {
          continue;
        }
        graded.set(
          raw.positionId,
          normalizeReferenceGrading({
            raw,
            position,
            targetBlocks,
            targetParagraphHashes: target.paragraphHashes,
            perspective,
            targetLanguage,
          }),
        );
      }
      return graded;
    },
    catch: (cause) => {
      aiAnalytics.captureError(cause);
      return new WorkflowIntegrationError({
        message: "Reference position grading failed",
        cause,
      });
    },
  });
};
