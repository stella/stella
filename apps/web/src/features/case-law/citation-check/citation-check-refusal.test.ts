import { describe, expect, test } from "bun:test";

import { ACTION_ADMISSION_REFUSALS } from "@stll/api-contract/action-admission";

import { citationCheckFailureOf } from "@/features/case-law/citation-check/citation-check-refusal";
import { APIError } from "@/lib/errors/api";

const errorOf = (status: number, code?: string) =>
  new APIError({ status, message: "Refused", ...(code && { code }) });

describe("what a check without an answer means", () => {
  test.each(["no_entitlement", "entitlement_inactive", "usage_limit_exceeded"])(
    "a usage refusal for %s keeps its reason",
    (reason) => {
      const error = new APIError({
        status: 402,
        code: "usage_limit_exceeded",
        message: "Refused",
        details: { reason, required: 1, available: 0 },
      });
      expect(citationCheckFailureOf(error)).toEqual({
        type: "refused",
        refusal: { reason: "usage_limit", limit: reason },
      });
    },
  );

  test("a code no one classified is final and reported, never a failure to retry", () => {
    for (const status of [400, 402, 403, 409, 423]) {
      expect(citationCheckFailureOf(errorOf(status, "added_later")).type).toBe(
        "unexpected",
      );
    }
  });

  test("a request the endpoint does not accept is final and reported", () => {
    for (const code of ["validation", undefined]) {
      expect(citationCheckFailureOf(errorOf(422, code))).toEqual({
        type: "unexpected",
        refusal: { reason: "not_checked" },
      });
    }
  });

  test("a session the server could not verify can be asked again", () => {
    expect(citationCheckFailureOf(errorOf(500, "internal_error")).type).toBe(
      "failed",
    );
  });

  test("an unclassified code on a transient status can be asked again", () => {
    for (const status of [429, 500, 503]) {
      expect(citationCheckFailureOf(errorOf(status, "added_later")).type).toBe(
        "failed",
      );
    }
  });

  test("an admission refusal is final exactly when its contract says not to retry", () => {
    for (const [code, { retryable, status }] of Object.entries(
      ACTION_ADMISSION_REFUSALS,
    )) {
      expect(citationCheckFailureOf(errorOf(status, code)).type).toBe(
        retryable ? "failed" : "refused",
      );
    }
  });

  test("the absent feature is final; an ended session and a lost reply are not", () => {
    expect(citationCheckFailureOf(errorOf(404)).type).toBe("refused");
    expect(citationCheckFailureOf(errorOf(401, "permission_denied")).type).toBe(
      "failed",
    );
    expect(citationCheckFailureOf(errorOf(403, "permission_denied")).type).toBe(
      "refused",
    );
    expect(
      citationCheckFailureOf(
        new APIError({ status: 0, message: "Lost", transportKind: "network" }),
      ).type,
    ).toBe("failed");
  });
});
