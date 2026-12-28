import { describe, expect, test } from "bun:test";

import { FALLBACK_DECISION_UNIQUE_INDEXES } from "@/api/db/online-unique-indexes";
import {
  CASE_LAW_DECISION_RETIRED_SLUGS_PKEY,
  CaseLawSlugsExhaustedError,
} from "@/api/handlers/case-law/decisions/retired-slugs";
import { isConcurrentIdentityInsert } from "@/api/handlers/case-law/ingestion/pipeline/decision-row";
import { PG_ERROR } from "@/api/lib/pg-error";

const uniqueViolation = (constraint: string): Error =>
  Object.assign(new Error("duplicate key value violates unique constraint"), {
    code: PG_ERROR.UNIQUE_VIOLATION,
    constraint,
  });

describe("isConcurrentIdentityInsert", () => {
  test.each(FALLBACK_DECISION_UNIQUE_INDEXES.map(({ name }) => name))(
    "treats a lost race on %s as contention",
    (name) => {
      expect(isConcurrentIdentityInsert(uniqueViolation(name))).toBe(true);
    },
  );

  test("treats a slug given up while the row was written as contention", () => {
    expect(
      isConcurrentIdentityInsert(
        uniqueViolation(CASE_LAW_DECISION_RETIRED_SLUGS_PKEY),
      ),
    ).toBe(true);
  });

  test("never treats an exhausted ladder as contention, whichever refusal ended it", () => {
    expect(
      isConcurrentIdentityInsert(
        new CaseLawSlugsExhaustedError({
          message: "every candidate held",
          cause: uniqueViolation(CASE_LAW_DECISION_RETIRED_SLUGS_PKEY),
        }),
      ),
    ).toBe(false);
  });

  test("leaves an unrelated unique violation to the caller", () => {
    expect(
      isConcurrentIdentityInsert(
        uniqueViolation("case_law_decisions_slug_uidx"),
      ),
    ).toBe(false);
  });
});
