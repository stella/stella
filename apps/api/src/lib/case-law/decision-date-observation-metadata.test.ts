import { expect, test } from "bun:test";

import {
  absentDecisionTextFields,
  readDecisionTextMetadata,
  storeDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@stll/case-law-ingestion-core/decision-text";

import {
  DECISION_DATE_OBSERVATION_METADATA_KEY,
  publicDateObservationMetadata,
} from "./decision-date-observation-metadata";

test("date observation evidence stays stored but only its exact reserved key is excluded from public metadata", () => {
  const evidence = {
    type: "stored-date-disagrees",
    candidateDate: "2020-06-12",
  };
  const stored = storeDecisionTextFields({
    metadata: {
      publisher: "Source",
      [DECISION_DATE_OBSERVATION_METADATA_KEY]: evidence,
      _stellaPartialObservation: { listingOnly: true },
      _stellaOtherPublisherValue: "retained",
      decisionDateObservation: "publisher value",
    },
    textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
  });
  expect(stored[DECISION_DATE_OBSERVATION_METADATA_KEY]).toEqual(evidence);
  expect(
    publicDateObservationMetadata(readDecisionTextMetadata(stored).metadata),
  ).toEqual({
    publisher: "Source",
    _stellaPartialObservation: { listingOnly: true },
    _stellaOtherPublisherValue: "retained",
    decisionDateObservation: "publisher value",
  });
});
