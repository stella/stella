import { panic } from "better-result";
import * as v from "valibot";

import { AGENT_INPUT_REFUSAL_REASON } from "@stll/agent-input";
import {
  legalAnswerBasisSchema,
  wordingCheckSchema,
} from "@stll/api-contract/legal-resolve";
import {
  LEGISLATION_EXPRESSION_KINDS,
  LEGISLATION_WINDOW_DISPOSITION_BASES,
  LEGISLATION_WINDOW_DISPOSITIONS,
} from "@stll/api-contract/legislation-expression";
import { LEGISLATION_DOCUMENT_STATUSES } from "@stll/api-contract/legislation-status";
import {
  exclusiveEndSchema,
  statedUntilSchema,
} from "@stll/api-contract/provision-wording-on-day";
import { PUBLIC_COUNTRY_UNAVAILABLE_CODE } from "@stll/api-contract/public-country-capability";
import type { TextGapKind } from "@stll/legal-ast/inline";
import type { GoverningWordingPosition } from "@stll/legal-ast/provision-preview";

import {
  DEFINED_TERM_GENERIC_PROVISIONS,
  DEFINED_TERM_SCOPES,
  DEFINED_TERM_USED_IN_MAX,
  DEFINES_TERMS_MAX,
  PROVISION_ABSENCE_STATUSES,
  PROVISION_STATUS,
  PROVISION_UNCOVERED_DATE_REASONS,
  USES_TERMS_MAX,
} from "../legal-search/legislation-provision-vocabulary";
import {
  passthroughId,
  projectionBranch,
  publicUrl,
} from "./projection-fields";

export const legalAnswerBasisProjection = v.strictObject({
  ...legalAnswerBasisSchema.entries,
  sourceDocument: v.optional(passthroughId()),
});

/**
 * What a version's dates mean: its kind, and whether its window is one the
 * text applied in. A window labelled anything but `effective` never applied,
 * however its dates read.
 */
export const statuteExpressionLabel = {
  windowEnd: v.optional(statedUntilSchema),
  expressionKind: v.picklist(LEGISLATION_EXPRESSION_KINDS),
  windowDisposition: v.picklist(LEGISLATION_WINDOW_DISPOSITIONS),
  windowDispositionBasis: v.nullable(
    v.picklist(Object.values(LEGISLATION_WINDOW_DISPOSITION_BASES).flat()),
  ),
} as const;

/**
 * The status of the consolidation a provision was read from, as
 * `read_statute` states it. An item's own `status` says only whether the
 * provision was read, so a found one is not thereby in force.
 */
const provisionDocumentStatus = {
  documentStatus: v.picklist(LEGISLATION_DOCUMENT_STATUSES),
} as const;

const provisionEntrySubject = {
  // The publisher's anchor, echoed so a batch reply says which entry it is.
  anchor: passthroughId(),
  eli: v.string(),
} as const;

// The provision's printed citation beside its reader link, absent where its
// jurisdiction has no citation profile.
const provisionCitation = { citation: v.optional(v.string()) } as const;

/**
 * Wording outside a read subdivision that governs it: the lead-in of each
 * unit it is nested in and the closing text after their lists, with the
 * anchor each is filed under. Empty for a whole provision and on a
 * continuation window of the same text. Source of truth: `governingWording`
 * (`@stll/legal-ast/provision-preview`).
 */
// Spelled here rather than imported: this module is loaded where only type
// imports of the AST package resolve. The `satisfies` keeps the two in step.
const GOVERNING_POSITIONS = [
  "lead-in",
  "closing",
] as const satisfies readonly GoverningWordingPosition[];

const governingText = {
  governingText: v.array(
    v.strictObject({
      anchor: passthroughId(),
      position: v.picklist(GOVERNING_POSITIONS),
      text: v.string(),
    }),
  ),
  // Present when governing wording past the bound was left out.
  governingTextTruncated: v.optional(v.literal(true)),
} as const;

// Spelled here for the reason above; the record keeps the list total.
const TEXT_GAP_KIND_NAMES = {
  picture: "picture",
  table: "table",
  formula: "formula",
  characters: "characters",
  "unclear-boundary": "unclear-boundary",
  "separate-file": "separate-file",
  "left-out": "left-out",
  "amends-other-act": "amends-other-act",
  "printed-elsewhere": "printed-elsewhere",
  "note-only": "note-only",
  "nothing-printed": "nothing-printed",
  "title-page-only": "title-page-only",
  "missing-in-source": "missing-in-source",
  "missing-in-source-part": "missing-in-source-part",
  "most-of-act": "most-of-act",
  other: "other",
} as const satisfies { readonly [Kind in TextGapKind]: Kind };

/**
 * What a statute's text is known to lack. Source of truth:
 * `statuteTextGapFields` (`statute-text-gaps.ts`). Absent where nothing is
 * known, which is not a statement that the text is complete.
 */
export const statuteTextGapsProjection = {
  inlineScriptWarning: v.optional(v.string()),
  textComplete: v.optional(
    v.pipe(
      v.literal(false),
      v.description(
        "Words of the source are missing. Absent means none are known to be, never that the text is complete.",
      ),
    ),
  ),
  textGaps: v.optional(
    v.pipe(
      v.strictObject({
        here: v.number(),
        elsewhere: v.number(),
        places: v.array(
          v.strictObject({
            where: v.picklist(["here", "elsewhere"]),
            kind: v.picklist(Object.values(TEXT_GAP_KIND_NAMES)),
            anchor: v.optional(passthroughId()),
            fileUrl: v.optional(publicUrl()),
            page: v.optional(v.number()),
          }),
        ),
        placesOmitted: v.optional(v.literal(true)),
      }),
      v.description(
        "Places with missing words: here, in the text of this answer, each marked [stella: text missing ...]; elsewhere, in the rest of the section (read_statute: of the act). missing-in-source-part: anywhere in the part `anchor` opens, so never call any text of that part complete. most-of-act: most of the act is missing here. fileUrl: the missing part's own file.",
      ),
    ),
  ),
} as const;

export type StatuteTextGaps = v.InferOutput<
  v.StrictObjectSchema<typeof statuteTextGapsProjection, undefined>
>;

/**
 * Where a found provision sits in its act. Source of truth:
 * `provisionHeadingPathFields` (`legislation-tools.ts`).
 */
const provisionHeadingPath = {
  headingPath: v.optional(
    v.pipe(
      v.array(v.string()),
      v.description(
        "Verbatim headings enclosing the provision, outermost first (part, title, division...), ending with its own designation and caption. First text window only.",
      ),
    ),
  ),
  // Present when middle headings past the bound were left out.
  headingPathTruncated: v.optional(v.literal(true)),
} as const;

/**
 * Terms a found provision defines and uses, read off its act. Source of
 * truth: `statuteTermFields` (`statute-defined-terms.ts`). Only a source
 * cleared for AI use answers with them, since they are derived from the
 * act's wording.
 */
const provisionTerms = {
  definesTerms: v.optional(
    v.pipe(
      v.array(
        v.strictObject({
          term: v.string(),
          scope: v.picklist(DEFINED_TERM_SCOPES),
          usedIn: v.optional(
            v.array(
              v.strictObject({
                headingPath: v.array(v.string()),
                // Publisher anchors, as read_statute's outline spells them.
                anchors: v.array(v.string()),
              }),
            ),
          ),
          usedInTotal: v.number(),
        }),
      ),
      v.description(
        `Terms this wording defines (dále jen, se rozumí; cs and sk acts), at most ${String(DEFINES_TERMS_MAX)}. scope local: confined to the title or unit its qualifier names. usedIn: other provisions using the term, by their top two headings, at most ${String(DEFINED_TERM_USED_IN_MAX)}; omitted past ${String(DEFINED_TERM_GENERIC_PROVISIONS)} (generic), usedInTotal still counts them. First text window only.`,
      ),
    ),
  ),
  usesTerms: v.optional(
    v.pipe(
      v.array(v.strictObject({ term: v.string(), definedIn: passthroughId() })),
      v.description(
        `Terms this wording uses that the act defines elsewhere, with the anchor of the governing definition, at most ${String(USES_TERMS_MAX)}. First text window only.`,
      ),
    ),
  ),
} as const;

/**
 * read_statute_provisions. Source of truth:
 * `handleReadStatuteProvisionsTool` (`legislation-tools.ts`). One entry per
 * requested item, in input order: a batch read reports per entry rather than
 * failing whole, so the union is discriminated on `status` and every absence
 * carries its own message.
 */
export const READ_STATUTE_PROVISIONS_PROJECTION = v.strictObject({
  items: v.array(
    v.variant("status", [
      projectionBranch(
        v.strictObject({
          ...provisionEntrySubject,
          url: v.nullable(publicUrl()),
          source_url: v.optional(publicUrl()),
          ...provisionCitation,
          documentId: passthroughId(),
          resourceName: passthroughId(),
          status: v.literal(PROVISION_STATUS.found),
          ...provisionDocumentStatus,
          wordingCheck: wordingCheckSchema,
          text: v.string(),
          ...statuteTextGapsProjection,
          ...governingText,
          ...provisionHeadingPath,
          ...provisionTerms,
          nextTextCursor: v.nullable(passthroughId()),
          truncated: v.boolean(),
          versionValidFrom: v.nullable(v.string()),
          versionValidTo: exclusiveEndSchema,
          ...statuteExpressionLabel,
        }),
      ),
      ...PROVISION_ABSENCE_STATUSES.map((status) => {
        const absence = {
          ...provisionEntrySubject,
          basis: legalAnswerBasisProjection,
          url: v.optional(v.nullable(publicUrl())),
          source_url: v.optional(publicUrl()),
          ...provisionCitation,
          message: v.string(),
        };
        switch (status) {
          case PROVISION_STATUS.uncoveredDate:
            return projectionBranch(
              v.strictObject({
                ...absence,
                reason: v.picklist(PROVISION_UNCOVERED_DATE_REASONS),
                status: v.literal(status),
              }),
            );
          case PROVISION_STATUS.notFound:
            return projectionBranch(
              v.strictObject({
                ...absence,
                reason: v.optional(v.literal(PUBLIC_COUNTRY_UNAVAILABLE_CODE)),
                status: v.literal(status),
              }),
            );
          case PROVISION_STATUS.provisionNotFound:
          case PROVISION_STATUS.unavailable:
            return projectionBranch(
              v.strictObject({
                ...absence,
                ...statuteTextGapsProjection,
                status: v.literal(status),
              }),
            );
          case PROVISION_STATUS.textWithheld:
            return projectionBranch(
              v.strictObject({ ...absence, status: v.literal(status) }),
            );
          default:
            status satisfies never;
            return panic("Unhandled provision absence status");
        }
      }),
      // An entry the input schema refused. It carries its position and its
      // issues rather than the subject fields, because the subject is what
      // failed to parse; the entries beside it are still answered.
      projectionBranch(
        v.strictObject({
          index: v.number(),
          issues: v.array(
            v.strictObject({
              message: v.string(),
              path: v.string(),
              reason: v.picklist(Object.values(AGENT_INPUT_REFUSAL_REASON)),
            }),
          ),
          message: v.string(),
          status: v.literal(PROVISION_STATUS.invalid),
          basis: legalAnswerBasisProjection,
        }),
      ),
    ]),
  ),
});

const statuteProvisionVersion = {
  url: v.nullable(publicUrl()),
  source_url: v.optional(publicUrl()),
  ...provisionCitation,
  documentId: passthroughId(),
  resourceName: passthroughId(),
  versionValidFrom: v.nullable(v.string()),
  versionValidTo: exclusiveEndSchema,
  ...provisionDocumentStatus,
  ...statuteExpressionLabel,
} as const;

/**
 * read_provision_history. Source of truth: `handleReadProvisionHistoryTool`
 * (`legislation-tools.ts`) over `readProvisionHistoryHandler`. A version in
 * which the anchor is absent is dropped by that handler; one whose structure
 * gave nothing to look in stays, as `unavailable`, because its absence would
 * read as the provision's. Whether a wording travels is a separate publisher
 * permission, so the items are discriminated on the same `status` vocabulary
 * the batch provision read answers in.
 */
export const READ_PROVISION_HISTORY_PROJECTION = v.strictObject({
  ...provisionEntrySubject,
  items: v.array(
    v.variant("status", [
      projectionBranch(
        v.strictObject({
          ...statuteProvisionVersion,
          status: v.literal(PROVISION_STATUS.found),
          text: v.string(),
          ...statuteTextGapsProjection,
          ...governingText,
          nextTextCursor: v.nullable(passthroughId()),
          truncated: v.boolean(),
        }),
      ),
      projectionBranch(
        v.strictObject({
          ...statuteProvisionVersion,
          message: v.string(),
          status: v.literal(PROVISION_STATUS.textWithheld),
        }),
      ),
      projectionBranch(
        v.strictObject({
          ...statuteProvisionVersion,
          ...statuteTextGapsProjection,
          message: v.string(),
          status: v.literal(PROVISION_STATUS.unavailable),
        }),
      ),
    ]),
  ),
  // Opaque `[versionValidFrom, documentId]` cursor, base64url-encoded.
  nextCursor: v.nullable(passthroughId()),
});
