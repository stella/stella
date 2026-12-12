import { expect, test } from "bun:test";
import * as v from "valibot";

import {
  PUBLISHER_METADATA_CONFLICT_KINDS,
  type PublisherMetadataConflict,
  publisherMetadataConflictsSchema,
} from "./case-law-publisher-metadata-conflicts";

const issuer = {
  kind: PUBLISHER_METADATA_CONFLICT_KINDS[1],
  field: "court",
  evidence: [
    { surface: "detail", value: "Krajský soud v Plzni" },
    { surface: "body-opening", value: "Krajský soud v Brně" },
  ],
  openingDate: {
    kind: "sitting",
    surface: "body-opening",
    value: "2024-02-29",
  },
} satisfies PublisherMetadataConflict;

test("publisher metadata conflicts keep the official and opening observations distinct", () => {
  expect(v.parse(publisherMetadataConflictsSchema, [issuer])).toEqual([issuer]);
  expect(
    v.safeParse(publisherMetadataConflictsSchema, [
      { ...issuer, evidence: issuer.evidence.slice(0, 1) },
    ]).success,
  ).toBe(false);
  expect(
    v.safeParse(publisherMetadataConflictsSchema, [
      {
        ...issuer,
        openingDate: { ...issuer.openingDate, value: "2025-02-29" },
      },
    ]).success,
  ).toBe(false);
  expect(
    v.safeParse(publisherMetadataConflictsSchema, [
      { ...issuer, openingDate: { ...issuer.openingDate, kind: "decision" } },
    ]).success,
  ).toBe(false);
});
