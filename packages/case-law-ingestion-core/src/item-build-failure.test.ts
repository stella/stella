import { describe, expect, test } from "bun:test";

import { FAILURE_REASON_GRADE, readFailureBrand } from "@stll/errors";

import { AdapterFetchError } from "./adapter-fetch-error";
import {
  ITEM_BUILD_FAILURE_KIND,
  itemBuildFailureOf,
  ListingItemError,
} from "./item-build-failure";

const LISTING_ITEM_ERROR_KINDS = [
  ITEM_BUILD_FAILURE_KIND.LISTING_INVALID,
  ITEM_BUILD_FAILURE_KIND.UNKEYABLE,
] as const;

const REWALK = { fromSlice: "2024-12-17", toSlice: "2024-12-17" } as const;

const gradeOf = (error: object) => {
  const brand = readFailureBrand(error);
  return brand === undefined
    ? undefined
    : { reason: brand.reason, grade: FAILURE_REASON_GRADE[brand.reason] };
};

describe("a listing row the adapter cannot ingest", () => {
  test.each(LISTING_ITEM_ERROR_KINDS)(
    "%s is never graded as an upstream outage",
    (kind) => {
      const error = new ListingItemError({
        adapterKey: "cz-regional",
        kind,
        message: "Listing row has no decision identity",
      });

      expect(gradeOf(error)).toEqual({
        reason: "publisher_record_unusable",
        grade: "anticipated",
      });
      expect(itemBuildFailureOf(error, "0 OSZT 188/2024", REWALK)).toEqual({
        kind,
        reference: "0 OSZT 188/2024",
      });
    },
  );
});

describe("the record of a failed item keeps the publisher's answer", () => {
  test.each([404, 410, 500, 503])("a %i answer is kept", (httpStatus) => {
    const error = new AdapterFetchError({
      adapterKey: "cz-regional",
      cursor: null,
      message: "CZ Regional document request failed",
      httpStatus,
    });
    expect(itemBuildFailureOf(error, "18 C 130/2024", REWALK)).toEqual({
      kind: ITEM_BUILD_FAILURE_KIND.READ_FAILED,
      reference: "18 C 130/2024",
      httpStatus,
      rewalk: REWALK,
    });
  });

  test("a gone document is not graded as an outage, a server error is", () => {
    const gradeAt = (httpStatus: number) =>
      gradeOf(
        new AdapterFetchError({
          adapterKey: "cz-regional",
          cursor: null,
          message: "CZ Regional document request failed",
          httpStatus,
        }),
      )?.reason;

    expect(gradeAt(404)).not.toBe("upstream_unavailable");
    expect(gradeAt(410)).not.toBe("upstream_unavailable");
    expect(gradeAt(503)).toBe("upstream_unavailable");
  });

  test("a failure that is no fetch is a build failure, not a read", () => {
    expect(
      itemBuildFailureOf(new TypeError("assembly broke"), null, REWALK),
    ).toEqual({
      kind: ITEM_BUILD_FAILURE_KIND.BUILD_FAILED,
      reference: null,
    });
  });
});
