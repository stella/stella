import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { ACTION_ADMISSION_REFUSALS } from "@stll/api-contract/action-admission";
import { AI_FAILURE_CODES } from "@stll/api-contract/ai-errors";
import {
  CITATION_CHECK_CHAT_ANONYMIZED_CODE,
  type CitationCheckRefusalCode,
} from "@stll/api-contract/citation-check";
import {
  API_VALIDATION_ERROR_CODE,
  CHAT_THREAD_NOT_FOUND_ERROR_CODE,
} from "@stll/api-contract/error";
import { assertProperty } from "@stll/property-testing";

import { citationCheckFailureOf } from "@/features/case-law/citation-check/citation-check-refusal";
import { APIError } from "@/lib/errors/api";

const errorOf = (status: number, code?: string) =>
  new APIError({ status, message: "Refused", ...(code && { code }) });

/** Every code the contract names, bound to it by the compiler. */
const NAMED_CODES = Object.keys({
  ...ACTION_ADMISSION_REFUSALS,
  [AI_FAILURE_CODES.own_key_required]: true,
  [AI_FAILURE_CODES.role_not_configured]: true,
  [API_VALIDATION_ERROR_CODE]: true,
  [CHAT_THREAD_NOT_FOUND_ERROR_CODE]: true,
  [CITATION_CHECK_CHAT_ANONYMIZED_CODE]: true,
  PUBLIC_READ_TIMEOUT: true,
  access_denied: true,
  account_access_unavailable: true,
  ai_config_stored_unreadable: true,
  ai_member_assignment_required: true,
  forbidden: true,
  internal_error: true,
  internal_server_error: true,
  permission_denied: true,
  upstream_unavailable: true,
  usage_limit_exceeded: true,
} satisfies Record<CitationCheckRefusalCode, unknown>);

const sentCode = fc.oneof(
  fc.constantFrom(...NAMED_CODES),
  fc.string({ minLength: 1 }),
);
const transientStatus = fc.oneof(
  fc.constant(429),
  fc.integer({ min: 500, max: 599 }),
);
// An ended session answers 401 and has its own notice.
const decidedStatus = fc
  .integer({ min: 400, max: 499 })
  .filter((status) => status !== 401 && status !== 429);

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

  test("a server that could not answer now can be asked again, whatever code it sends", async () => {
    await assertProperty(
      "a server that could not answer now can be asked again, whatever code it sends",
      fc.property(
        transientStatus,
        fc.option(sentCode, { nil: undefined }),
        (status, sent) => {
          expect(citationCheckFailureOf(errorOf(status, sent))).toEqual({
            type: "failed",
          });
        },
      ),
    );
  });

  test("on any other status the code alone decides", async () => {
    await assertProperty(
      "on any other status the code alone decides",
      fc.property(
        decidedStatus,
        decidedStatus,
        sentCode,
        (left, right, sent) => {
          expect(citationCheckFailureOf(errorOf(left, sent))).toEqual(
            citationCheckFailureOf(errorOf(right, sent)),
          );
        },
      ),
    );
  });

  test("an admission refusal is final when its contract says not to retry and its status is not transient", () => {
    for (const [code, { retryable, status }] of Object.entries(
      ACTION_ADMISSION_REFUSALS,
    )) {
      expect(citationCheckFailureOf(errorOf(status, code)).type).toBe(
        retryable || status >= 500 ? "failed" : "refused",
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
