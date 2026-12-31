import { describe, expect, test } from "bun:test";

import { ApiProtocolFailure } from "@stll/api-client";
import {
  AI_FAILURE_CODES,
  API_VALIDATION_ERROR_CODE,
  PREVIEW_UNAVAILABLE_ERROR_CODE,
} from "@stll/api-contract";
import {
  CATEGORY_LIMIT_REACHED_CODE,
  CATEGORY_NOT_FOUND_ERROR_CODE,
  CLAUSE_LIMIT_ERROR_CODE,
} from "@stll/api-contract/error";
import { LIBRARY_COLLECTION_LIMIT_REACHED_CODE } from "@stll/api-contract/library";
import { MODEL_RUN_CAP_CODES } from "@stll/api-contract/model-run-caps";
import { LETTERHEAD_NOT_APPLIED_CODE } from "@stll/api-contract/organization-letterhead";
import { PROPERTY_OPTION_IN_USE_CODE } from "@stll/api-contract/property-policy";
import {
  MEMBER_ACCESS_LOST_CODE,
  MEMBER_AI_REFUSAL_CODE,
} from "@stll/api-contract/refusal-constants";
import { SWITCHED_OFF_ON_COMPUTER } from "@stll/api-contract/report-export-error";

import messages from "@/i18n/langs/en.json";
import { userErrorFromThrown, userErrorMessage } from "@/lib/errors/user-safe";

import {
  apiCodeMessage,
  APIError,
  apiErrorOrigin,
  isDisplayableAPIError,
  isPreviewUnavailableError,
  isUnconfirmedWriteError,
  shouldRetryAPIRequest,
  toAPIError,
} from "./api";
import type { OptionInUse } from "./api";

test("letterhead refusals give a recovery action without exposing server wording", () => {
  const error = toAPIError({
    status: 422,
    value: { code: LETTERHEAD_NOT_APPLIED_CODE, message: "Server wording" },
  });
  expect(isDisplayableAPIError(error)).toBe(true);
  expect(error.message).toBe(messages.errors.apiCodes.letterheadNotApplied);
});

test.each([
  ["invoice_receipt_refunded", messages.billing.refunds.voidFirst],
  ["invoice_refund_unavailable", messages.billing.refunds.unavailable],
])("a refund refusal gives the recovery action for %s", (code, message) => {
  const error = toAPIError({
    status: 409,
    value: { code, message: "Server wording" },
  });
  expect(isDisplayableAPIError(error)).toBe(true);
  expect(error.message).toBe(message);
});

test("a playbook the matter offers no type for names the type and the next step", () => {
  const refusal = (playbookType?: { current: string }) =>
    toAPIError({
      status: 400,
      value: {
        code: "playbook_scope_unresolved",
        message: "Server wording",
        ...(playbookType && { playbookType }),
      },
    });
  expect(refusal({ current: "Addendum" }).message).toBe(
    messages.errors.apiCodes.playbookScopeUnresolved.replace(
      "{type}",
      () => "Addendum",
    ),
  );
  expect(refusal().message).toBe(messages.workspaces.playbooks.runFailed);
});

test("a refused change of an option names the option and the column that uses it", () => {
  const refusal = (optionsInUse?: OptionInUse[]) =>
    userErrorMessage(
      {
        status: 409,
        value: {
          code: PROPERTY_OPTION_IN_USE_CODE,
          message: "Server wording",
          ...(optionsInUse && { optionsInUse }),
        },
      },
      "The caller's own wording",
    );
  expect(refusal([{ option: "NDA", columns: ["Penalty"] }])).toBe(
    "The option “NDA” can't be renamed or removed. The condition of the column “Penalty” uses it.",
  );
  expect(refusal([{ option: "NDA", columns: ["Penalty", "Term"] }])).toBe(
    "The option “NDA” can't be renamed or removed. The conditions of the columns “Penalty” and “Term” use it.",
  );
  expect(
    refusal(
      ["A", "B", "C", "D", "E"].map((option) => ({
        option,
        columns: ["Term"],
      })),
    ),
  ).toBe(
    "The options “A”, “B”, “C”, and others can't be renamed or removed. The condition of the column “Term” uses them.",
  );
  expect(refusal()).not.toContain("Server wording");
});

describe("files with no preview", () => {
  test("the wire code reads back as that state, with its own message", () => {
    const error = toAPIError({
      status: 400,
      value: {
        code: PREVIEW_UNAVAILABLE_ERROR_CODE,
        message: "Server wording",
      },
    });

    expect(isPreviewUnavailableError(error)).toBe(true);
    expect(error.message).toBe(messages.search.previewUnavailable);
  });

  test("any other refusal does not", () => {
    expect(
      isPreviewUnavailableError(toAPIError({ status: 400, value: "Bad" })),
    ).toBe(false);
    expect(isPreviewUnavailableError(new TypeError("Bad"))).toBe(false);
  });
});

describe("AI API failures", () => {
  test.each(Object.values(AI_FAILURE_CODES))(
    "localizes and displays %s",
    (code) => {
      const error = toAPIError({
        status: 502,
        value: { code, message: "Private provider detail" },
      });

      expect(isDisplayableAPIError(error)).toBe(true);
      expect(userErrorFromThrown(error, "Generic fallback")).toBe(
        error.message,
      );
      expect(error.message).not.toBe("Generic fallback");
      expect(error.message).not.toBe("Private provider detail");
    },
  );

  test("shows a retry message for an incomplete model output", () => {
    const error = toAPIError({
      status: 502,
      value: {
        code: AI_FAILURE_CODES.output_incomplete,
        message: "Failed to improve search query",
      },
    });

    expect(isDisplayableAPIError(error)).toBe(true);
    expect(userErrorFromThrown(error, "Something went wrong")).toBe(
      messages.chat.sendErrorStreamIncomplete,
    );
  });

  test.each([
    [
      AI_FAILURE_CODES.output_moderated,
      messages.errors.apiCodes.aiOutputModerated,
    ],
    [AI_FAILURE_CODES.prompt_blocked, messages.errors.apiCodes.aiPromptBlocked],
    [AI_FAILURE_CODES.unknown, messages.errors.apiCodes.aiUnknown],
    [
      AI_FAILURE_CODES.deadline_exceeded,
      messages.errors.apiCodes.aiDeadlineExceeded,
    ],
    [
      AI_FAILURE_CODES.provider_task_unsupported,
      messages.errors.apiCodes.aiProviderTaskUnsupported,
    ],
    [
      AI_FAILURE_CODES.model_unavailable,
      messages.chat.sendErrorModelUnavailable,
    ],
  ])("shows the specific message for %s", (code, message) => {
    const error = toAPIError({
      status: 502,
      value: { code, message: "Private provider detail" },
    });

    expect(error.message).toBe(message);
  });
});

describe("server errors outside AI", () => {
  test("a generic server error keeps the caller's fallback", () => {
    const error = toAPIError({
      status: 500,
      value: { code: "internal_server_error", message: "Server detail" },
    });

    expect(userErrorFromThrown(error, "Action failed")).toBe("Action failed");
  });
});

describe("transport failures", () => {
  test.each([
    ["network", messages.common.networkError],
    ["timeout", messages.transportErrors.timeout],
  ] as const)("localizes %s failures", (kind, expectedMessage) => {
    const error = toAPIError({ status: 0, value: null, kind });

    expect(error.message).toBe(expectedMessage);
  });

  test.each([
    { transportKind: "network" },
    { transportKind: "timeout" },
    { transportKind: "aborted" },
  ] as const)(
    "a request that ended with $transportKind cannot carry a status",
    ({ transportKind }) => {
      expect(() => apiErrorOrigin({ status: 503, transportKind })).toThrow(
        "has no status",
      );
      expect(apiErrorOrigin({ status: 0, transportKind })).toEqual({
        status: 0,
        transportKind,
      });
    },
  );

  // Typed as plain numbers, as a status read back from data is.
  const statuses: number[] = [0, 503];
  test.each(statuses)(
    "a status of %i that arrives as a number says whether the server answered",
    (status) => {
      const unanswered = status === 0;
      const errors = [
        new APIError({ status, message: "Lost" }),
        new APIError({
          ...apiErrorOrigin({ status, transportKind: undefined }),
          message: "Lost",
        }),
        toAPIError({ status, value: "Lost" }),
      ];

      for (const error of errors) {
        expect(error.status).toBe(status);
        expect(error.transportKind).toBe(unanswered ? "network" : undefined);
        expect(isUnconfirmedWriteError(error)).toBe(unanswered);
      }
    },
  );

  test("keeps an aborted request distinct from a network failure", () => {
    const error = toAPIError({
      status: 0,
      value: null,
      kind: "aborted",
      cause: new DOMException("Cancelled", "AbortError"),
    });

    expect(error.transportKind).toBe("aborted");
    expect(error.message).not.toBe(messages.common.networkError);
  });
});

test.each([
  ["GET", 200, false, 0, messages.errors.api.unknown],
  ["GET", 401, false, 401, messages.errors.api.unauthorized],
  ["GET", 503, true, 503, messages.errors.api.serviceUnavailable],
  ["GET", 504, true, 504, messages.errors.api.serviceUnavailable],
  ["GET", 429, true, 429, messages.errors.api.rateLimited],
  ["POST", 503, false, 503, messages.errors.api.serviceUnavailable],
  ["POST", 200, false, 0, messages.errors.api.unknown],
] as const)(
  "a protocol failure on %s with HTTP %i keeps its status and has bounded retry behavior",
  (method, httpStatus, retry, status, message) => {
    const cause = new ApiProtocolFailure({
      reason: "media",
      method,
      httpStatus,
      routeTemplate: "/reports",
      message: "Unexpected media",
    });
    const error = toAPIError({
      status: 0,
      kind: "protocol",
      value: null,
      cause,
    });
    expect(error.message).toBe(message);
    expect(error.status).toBe(status);
    expect(isUnconfirmedWriteError(error)).toBe(false);
    expect(shouldRetryAPIRequest(0, error)).toBe(retry);
    expect(shouldRetryAPIRequest(10, error)).toBe(false);
  },
);

describe("validation API failures", () => {
  test.each([
    [302, messages.errors.api.unknown],
    [422, messages.errors.apiCodes.validationTooLong],
    [503, messages.errors.api.serviceUnavailable],
  ])("maps validation code at status %i", (status, expectedMessage) => {
    const error = toAPIError({
      status,
      value: {
        code: API_VALIDATION_ERROR_CODE,
        message: "Private validation detail",
        issues: [{ field: "name", constraint: "maxLength", limit: 256 }],
      },
    });

    expect(error.message).toBe(
      expectedMessage.replace("{limit, number}", "256"),
    );
  });
});

describe("a refusal of who is asking", () => {
  test.each([
    {
      name: "an expired session",
      status: 401,
      code: "permission_denied",
      shown: messages.errors.api.unauthorized,
    },
    {
      name: "a role that does not allow the action",
      status: 403,
      code: "permission_denied",
      shown: messages.errors.api.forbidden,
    },
    {
      name: "a session the auth server refused",
      status: 401,
      code: "UNAUTHORIZED",
      shown: messages.errors.api.unauthorized,
    },
    {
      name: "a bare 401",
      status: 401,
      code: undefined,
      shown: messages.errors.api.unauthorized,
    },
  ])("$name shows the status message", ({ status, code, shown }) => {
    const value = { code, message: "Raw refusal" };

    expect(userErrorMessage({ status, value }, "Generic fallback")).toBe(shown);
  });

  test("401 and 403 never read the same", () => {
    expect(messages.errors.api.unauthorized).not.toBe(
      messages.errors.api.forbidden,
    );
  });

  test.each([
    { status: 401, code: "INVALID_EMAIL_OR_PASSWORD" },
    { status: 403, code: "EMAIL_NOT_VERIFIED" },
    { status: 400, code: "permission_denied" },
  ])("$code on $status keeps the caller's wording", ({ status, code }) => {
    const value = { code, message: "Raw refusal" };

    expect(userErrorMessage({ status, value }, "Generic fallback")).toBe(
      "Generic fallback",
    );
  });
});

describe("organization run caps", () => {
  test("a refusal reads the same wherever it surfaces, whichever feature's run was refused", () => {
    const expected = {
      [MODEL_RUN_CAP_CODES.active]:
        messages.errors.apiCodes.runActiveLimitReached,
      [MODEL_RUN_CAP_CODES.daily]:
        messages.errors.apiCodes.runDailyLimitReached,
    };
    for (const code of Object.values(MODEL_RUN_CAP_CODES)) {
      // The server names its own runs; the surface says what to do next.
      for (const serverMessage of [
        "This organization has reached its daily limit of document reviews.",
        "This organization has reached its limit of list AI runs in progress (verifications and fact extractions).",
      ]) {
        const response = {
          status: 429,
          value: { code, message: serverMessage, retryable: true },
        };
        // The document review panel's message and the toast AVT raises.
        expect(userErrorMessage(response, "Generic failure")).toBe(
          expected[code],
        );
        expect(toAPIError(response).message).toBe(expected[code]);
      }
    }
  });
});

test("clause, category and memory refusals tell the user what to do next", () => {
  for (const [status, code, message] of [
    [400, CLAUSE_LIMIT_ERROR_CODE, messages.clauses.limitReached],
    [400, CATEGORY_LIMIT_REACHED_CODE, messages.templates.categoryLimitReached],
    [
      409,
      LIBRARY_COLLECTION_LIMIT_REACHED_CODE,
      messages.internalLibrary.collectionLimitReached,
    ],
    [409, "memory_already_everywhere", messages.memory.everywhere.alreadySaved],
    [409, "memory_content_changed", messages.memory.everywhere.changed],
    [409, "memory_not_in_use", messages.memory.everywhere.changed],
    [404, CATEGORY_NOT_FOUND_ERROR_CODE, messages.templates.categoryMissing],
  ] as const) {
    expect(
      toAPIError({ status, value: { code, message: "Server wording" } })
        .message,
    ).toBe(message);
  }
});

test("what an agent on a computer says once it was switched off reads the same with and without its code", () => {
  for (const [code, message] of Object.entries(SWITCHED_OFF_ON_COMPUTER)) {
    expect(apiCodeMessage(code)).toBe(message);
  }
});

test.each([
  [MEMBER_AI_REFUSAL_CODE.seatRequired, messages.ai.keyRequired.seatRequired],
  [
    MEMBER_AI_REFUSAL_CODE.settingsUnreadable,
    messages.ai.keyRequired.configUnreadable,
  ],
  [MEMBER_ACCESS_LOST_CODE.matter, messages.errors.apiCodes.accessDenied],
  [MEMBER_ACCESS_LOST_CODE.role, messages.errors.apiCodes.forbidden],
])("%s is said in the member's language", (code, message) => {
  expect(apiCodeMessage(code)).toBe(message);
});
