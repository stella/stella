import * as v from "valibot";

import {
  boundedRetrievedAtSchema,
  caseLawBodySourceSchemasOf,
} from "@stll/api-contract/case-law-body-source-shape";
import { COURT_TIER_LABELS } from "@stll/api-contract/case-law-court-tiers";
import { extractionWarningsSchema } from "@stll/api-contract/case-law-extraction-warnings";
import {
  READER_PAGE_MAX_CHARS,
  READER_PROVISION_ANCHOR_MAX_CHARS,
  READER_PROVISION_ANCHOR_MIN_CHARS,
} from "@stll/api-contract/limits";
import { PROVISION_LINK_STATUS_TYPES } from "@stll/api-contract/provision-link-status";
import {
  boundedDaySchema,
  provisionWordingOnDaySchema,
  statedUntilSchema,
} from "@stll/api-contract/provision-wording-on-day";
import { sourceAttributionSchema } from "@stll/api-contract/source-attribution";
import { DECISION_PRIMARY_REFERENCE_TYPES } from "@stll/legal-ast/decision-identifier";
import { blockSchema } from "@stll/legal-ast/document-ast";

// Bundled into browser apps: the plain retrieval time keeps the API's
// instant check (and its time library) out of them.
const { linklessDecisionBodySourceSchema } = caseLawBodySourceSchemasOf(
  boundedRetrievedAtSchema,
);

const readerMetadataSchema = v.strictObject({
  extractionWarnings: extractionWarningsSchema,
  // The decision's own link is the one publisher link (`url`).
  bodySource: v.optional(linklessDecisionBodySourceSchema),
  decisionId: v.string(),
  caseNumber: v.string(),
  caseNumberType: v.picklist(DECISION_PRIMARY_REFERENCE_TYPES),
  courtAbbreviation: v.nullable(v.string()),
  courtTier: v.picklist(COURT_TIER_LABELS),
  language: v.string(),
  court: v.string(),
  country: v.string(),
  date: v.nullable(v.string()),
  ecli: v.nullable(v.string()),
  url: v.nullable(v.string()),
});
const withheldReasonSchema = v.strictObject({
  code: v.literal("source_licence"),
  message: v.string(),
});
const readerOutlineSchema = v.strictObject({
  anchorId: v.string(),
  title: v.string(),
  level: v.number(),
});
const readerWindowSchema = v.strictObject({
  anchorId: v.string(),
  number: v.nullable(v.number()),
  text: v.string(),
});
// Only the opening owns the credit. Repeating it on every page exceeds the
// host schema budget and duplicates the reader's retained opening metadata.
const openingMetadataSchema = v.strictObject({
  ...readerMetadataSchema.entries,
  sourceAttribution: v.exactOptional(sourceAttributionSchema),
});
export const openDecisionOutput = v.variant("status", [
  v.strictObject({
    status: v.literal("available"),
    metadata: openingMetadataSchema,
    outline: v.array(readerOutlineSchema),
    window: v.array(readerWindowSchema),
    truncated: v.boolean(),
  }),
  v.strictObject({
    status: v.literal("withheld"),
    metadata: openingMetadataSchema,
    withheldReason: withheldReasonSchema,
  }),
  v.strictObject({
    status: v.literal("unavailable"),
    metadata: openingMetadataSchema,
  }),
]);
const citationAnchorSchema = v.strictObject({
  pieceId: v.string(),
  start: v.number(),
  end: v.number(),
  citationId: v.string(),
  decisionId: v.string(),
  url: v.nullable(v.string()),
});
type DaySchema = v.GenericSchema<string>;

/**
 * From one day schema, so the served contract and the browser readers share
 * one shape and differ only in how strictly they check the day.
 */
const provisionAnchorSchemaOf = <const TDay extends DaySchema>(day: TDay) =>
  v.strictObject({
    url: v.nullable(v.string()),
    pieceId: v.string(),
    start: v.number(),
    end: v.number(),
    provision: v.strictObject({
      document_id: v.pipe(v.string(), v.uuid()),
      anchor: v.pipe(
        v.string(),
        v.minLength(READER_PROVISION_ANCHOR_MIN_CHARS),
        v.maxLength(READER_PROVISION_ANCHOR_MAX_CHARS),
      ),
      cited_anchor: v.optional(
        v.pipe(
          v.string(),
          v.minLength(READER_PROVISION_ANCHOR_MIN_CHARS),
          v.maxLength(READER_PROVISION_ANCHOR_MAX_CHARS),
        ),
      ),
      // Absent from a page of a server that does not send it, which a card can
      // meet while a deployment replaces its servers; it is read for today.
      as_of: v.optional(day),
    }),
  });
export const provisionAnchorSchema = provisionAnchorSchemaOf(boundedDaySchema);
const blockFragmentSchema = v.strictObject({
  blockId: v.string(),
  offset: v.number(),
  totalChars: v.number(),
  json: v.string(),
});
// Metadata is shared by every outcome, so it is published once beside the
// outcome union rather than inside each branch.
export const blocksDecisionOutputOf = <const TDay extends DaySchema>(
  day: TDay,
) =>
  v.strictObject({
    metadata: readerMetadataSchema,
    content: v.variant("status", [
      v.strictObject({
        status: v.literal("available"),
        phase: v.picklist(["blocks", "citations", "provisions"]),
        otherEdition: v.optional(v.pipe(v.string(), v.nonEmpty())),
        items: v.array(blockSchema),
        blockFragments: v.array(blockFragmentSchema),
        citationAnchors: v.array(citationAnchorSchema),
        provisionAnchors: v.array(provisionAnchorSchemaOf(day)),
        provisionStatus: v.nullable(
          v.strictObject({ type: v.picklist(PROVISION_LINK_STATUS_TYPES) }),
        ),
        nextCursor: v.nullable(v.string()),
        limit: v.literal(READER_PAGE_MAX_CHARS),
      }),
      v.strictObject({
        status: v.literal("withheld"),
        withheldReason: withheldReasonSchema,
      }),
      v.strictObject({ status: v.literal("unavailable") }),
    ]),
  });
export const browserBlocksDecisionOutput =
  blocksDecisionOutputOf(boundedDaySchema);
const previewHeading = v.strictObject({
  anchorId: v.string(),
  level: v.number(),
  text: v.string(),
});
// Not a list of the known kinds: the view reads one it lacks as a gap too.
const previewGaps = v.optional(
  v.array(
    v.strictObject({
      kind: v.string(),
      file: v.optional(v.string()),
      page: v.optional(v.number()),
      at: v.number(),
    }),
  ),
);
export const provisionPreviewOutput = v.strictObject({
  url: v.nullable(v.string()),
  /** The statute's country, whose publisher grammar its anchors are in. */
  country: v.string(),
  documentId: v.string(),
  language: v.string(),
  anchorId: v.string(),
  citedAnchorId: v.nullable(v.string()),
  // Absent as `as_of` above can be; the wording is then shown without a date.
  wordingOnDay: v.optional(provisionWordingOnDaySchema),
  windowEnd: v.optional(statedUntilSchema),
  headings: v.array(previewHeading),
  heading: v.nullable(
    v.strictObject({
      id: v.string(),
      ...previewHeading.entries,
      gaps: previewGaps,
    }),
  ),
  blocks: v.array(
    v.strictObject({
      id: v.string(),
      anchorId: v.string(),
      text: v.string(),
      gaps: previewGaps,
    }),
  ),
  /** Words missing in the act or the part around the blocks. */
  otherGaps: v.optional(
    v.array(
      v.strictObject({
        kind: v.string(),
        file: v.optional(v.string()),
        page: v.optional(v.number()),
        anchorId: v.nullable(v.string()),
      }),
    ),
  ),
});
