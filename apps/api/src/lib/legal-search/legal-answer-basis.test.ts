import { expect, test } from "bun:test";
import * as v from "valibot";

import {
  legalResolveResponseSchema,
  WORDING_MISS,
} from "@stll/api-contract/legal-resolve";

import { READ_STATUTE_PROVISIONS_PROJECTION } from "@/api/lib/chat/legislation-result-projections";

import { wordingBasis, wordingCheck, wordingMiss } from "./legal-answer-basis";
import {
  PROVISION_READ_STATUSES,
  PROVISION_STATUS,
} from "./legislation-provision-vocabulary";

const scope = "CZ/2012/89";
const asOf = "2013-01-01";
const basis = wordingBasis({ scope, asOf });

test("each negative resolve and provision answer requires its read basis", () => {
  const absent = legalResolveResponseSchema.options[1];
  for (const reason of absent.entries.reason.options) {
    const answer = { status: "not_found", reason };
    expect(v.is(legalResolveResponseSchema, { ...answer, basis })).toBe(true);
    expect(v.is(legalResolveResponseSchema, answer)).toBe(false);
  }
  const provision = READ_STATUTE_PROVISIONS_PROJECTION.entries.items.item;
  expect(provision.options).toHaveLength(PROVISION_READ_STATUSES.length);
  for (const status of PROVISION_READ_STATUSES) {
    if (status === PROVISION_STATUS.found) {
      continue;
    }
    const reasons =
      status === PROVISION_STATUS.uncoveredDate
        ? Object.values(WORDING_MISS)
        : [undefined];
    for (const reason of reasons) {
      const answer = {
        status,
        message: "No matching wording",
        ...(status === PROVISION_STATUS.invalid
          ? { index: 0, issues: [] }
          : { eli: scope, anchor: "par_1" }),
        ...(reason === undefined ? {} : { reason }),
      };
      expect(v.is(provision, { ...answer, basis })).toBe(true);
      expect(v.is(provision, answer)).toBe(false);
    }
  }
});

test("removing the publisher record leaves only a stored date boundary", () => {
  const read = {
    scope,
    asOf,
    previousEnd: "2012-01-01",
    nextStart: null,
    never: null,
  };
  expect(wordingMiss({ ...read, repeal: "record" }).reason).toBe(
    WORDING_MISS.repealed,
  );
  expect(wordingMiss({ ...read, repeal: null }).reason).toBe(
    WORDING_MISS.afterLast,
  );
});

test("original and undated texts never certify a dated wording", () => {
  const row = {
    versionValidFrom: null,
    versionValidTo: null,
    windowDisposition: "effective",
  } as const;
  expect(wordingCheck({ ...row, expressionKind: "consolidation" })).toBe(
    "date_unchecked",
  );
  expect(wordingCheck({ ...row, expressionKind: "unversioned" })).toBe(
    "date_unchecked",
  );
  expect(wordingCheck({ ...row, expressionKind: "promulgated" })).toBe(
    "original_wording",
  );
});
