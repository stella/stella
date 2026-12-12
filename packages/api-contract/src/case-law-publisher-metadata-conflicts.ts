import { panic } from "better-result";
import * as v from "valibot";

import { isApiDate } from "./api-date";

export const PUBLISHER_METADATA_CONFLICT_KINDS = [
  "listing-detail-disagreement",
  "issuing-court-conflict",
  "decision-date-precedes-docket-year",
] as const;
export const PUBLISHER_METADATA_CONFLICTS_KEY = "publisherMetadataConflicts";
export const PUBLISHER_METADATA_CONFLICT_LIMIT = 6;

const evidenceValue = v.pipe(v.string(), v.minLength(1), v.maxLength(512));
const structuredEvidence = v.strictObject({
  surface: v.picklist(["listing", "detail"]),
  value: evidenceValue,
});

const structuredEvidenceList = v.pipe(
  v.array(structuredEvidence),
  v.minLength(2),
  v.maxLength(4),
);

export const publisherMetadataConflictSchema = v.variant("kind", [
  v.strictObject({
    kind: v.literal(PUBLISHER_METADATA_CONFLICT_KINDS[0]),
    field: v.picklist(["court", "decisionDate", "ecli", "caseNumber"]),
    evidence: structuredEvidenceList,
  }),
  v.strictObject({
    kind: v.literal(PUBLISHER_METADATA_CONFLICT_KINDS[1]),
    field: v.literal("court"),
    evidence: v.pipe(
      v.array(
        v.strictObject({
          surface: v.picklist(["listing", "detail", "body-opening"]),
          value: evidenceValue,
        }),
      ),
      v.minLength(2),
      v.maxLength(4),
    ),
    openingDate: v.optional(
      v.strictObject({
        kind: v.literal("sitting"),
        surface: v.literal("body-opening"),
        value: v.pipe(
          v.string(),
          v.maxLength(10),
          v.regex(/^\d{4}-\d{2}-\d{2}$/u),
          v.description("Sitting date in YYYY-MM-DD format"),
        ),
      }),
    ),
  }),
  v.strictObject({
    kind: v.literal(PUBLISHER_METADATA_CONFLICT_KINDS[2]),
    field: v.literal("decisionDate"),
    evidence: structuredEvidenceList,
  }),
]);

export const publisherMetadataConflictsWireSchema = v.pipe(
  v.array(publisherMetadataConflictSchema),
  v.minLength(1),
  v.maxLength(PUBLISHER_METADATA_CONFLICT_LIMIT),
);

export type PublisherMetadataConflict = v.InferOutput<
  typeof publisherMetadataConflictSchema
>;

const hasCorroboratedEvidence = (
  conflict: PublisherMetadataConflict,
): boolean => {
  const surfaces = new Set(conflict.evidence.map(({ surface }) => surface));
  switch (conflict.kind) {
    case "listing-detail-disagreement":
      return surfaces.has("listing") && surfaces.has("detail");
    case "issuing-court-conflict":
      return (
        surfaces.has("body-opening") &&
        (surfaces.has("listing") || surfaces.has("detail")) &&
        (conflict.openingDate === undefined ||
          isApiDate(conflict.openingDate.value))
      );
    case "decision-date-precedes-docket-year":
      return true;
    default: {
      conflict satisfies never;
      return panic("Unexpected publisher metadata conflict kind");
    }
  }
};

/** Storage readers check evidence relationships before serving the wire fields. */
export const publisherMetadataConflictsSchema = v.pipe(
  publisherMetadataConflictsWireSchema,
  v.check(
    (conflicts) => conflicts.every(hasCorroboratedEvidence),
    "Expected publisher evidence from the named sources and a valid sitting date",
  ),
);
