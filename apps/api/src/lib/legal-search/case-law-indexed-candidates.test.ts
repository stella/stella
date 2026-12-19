import { expect, test } from "bun:test";

import { DECISION_INSTANCE } from "@stll/api-contract/decision-instance";

import { toSafeId } from "@/api/lib/branded-types";
import { indexedCaseLawCandidateRow } from "@/api/lib/legal-search/case-law-indexed-candidates";
import { CASE_LAW_RANKING_SIGNAL_FIELDS } from "@/api/lib/legal-search/case-law-ranking-signals";

const HIT = {
  court: "Úřad pro ochranu hospodářské soutěže",
  jurisdiction: "CZE",
  [CASE_LAW_RANKING_SIGNAL_FIELDS.citationAuthorityBucket]: 0,
  [CASE_LAW_RANKING_SIGNAL_FIELDS.languageGroupShared]: false,
  [CASE_LAW_RANKING_SIGNAL_FIELDS.passageCount]: 2,
};

const copyAt = (
  instance: (typeof DECISION_INSTANCE)[keyof typeof DECISION_INSTANCE] | null,
) => ({
  id: toSafeId<"caseLawDecision">("019ffb96-4681-7000-a686-24fa6d88674e"),
  appliedRevision: toSafeId<"corpusIndexProjectionIntent">(
    "019ffb96-4681-7000-a686-24fa6d88674f",
  ),
  appliedGeneration: "case_law_v11",
  instance,
  workGroupKey: null,
});

test("an index hit ranks at the instance its servable copy states", () => {
  for (const instance of [
    null,
    DECISION_INSTANCE.FIRST,
    DECISION_INSTANCE.SECOND,
  ]) {
    expect(indexedCaseLawCandidateRow(copyAt(instance), HIT)?.instance).toBe(
      instance,
    );
  }
});

test("a field on the passage never overrides the copy's instance", () => {
  // The index stores no instance; a stray field of that name is not read.
  const row = indexedCaseLawCandidateRow(copyAt(null), {
    ...HIT,
    decision_instance: DECISION_INSTANCE.SECOND,
  });
  expect(row?.instance).toBeNull();
});

test("a hit folds by the work its servable copy names, never by the index's group key", () => {
  // The stored key also groups distinct decisions of one docket; the copy's
  // work key says whether this decision is a version of a work at all.
  const stored = {
    ...HIT,
    [CASE_LAW_RANKING_SIGNAL_FIELDS.languageGroupKey]: "src:docket-1",
    [CASE_LAW_RANKING_SIGNAL_FIELDS.languageGroupShared]: true,
  };
  expect(
    indexedCaseLawCandidateRow(copyAt(null), stored)?.workGroupKey,
  ).toBeNull();
  expect(
    indexedCaseLawCandidateRow(
      { ...copyAt(null), workGroupKey: "ECLI:XX:TEST:1" },
      stored,
    )?.workGroupKey,
  ).toBe("ECLI:XX:TEST:1");
});
