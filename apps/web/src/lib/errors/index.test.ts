import { organizationClient } from "better-auth/client/plugins";
import { describe, expect, test } from "bun:test";

import {
  API_FILE_SECURITY_REJECTED_ERROR_CODE,
  CLAUSE_DIRECTIVES_INVALID_CODE,
} from "@stll/api-contract";
import { HOSTED_CHECKOUT_REFUSAL_CODE } from "@stll/api-contract/hosted-checkout";
import { FILE_PROPERTY_TYPE_IMMUTABLE_CODE } from "@stll/api-contract/property-policy";
import { CREDIT_NOTE_EXCEEDS_ORIGINAL_CODE } from "@stll/api-contract/refusal-constants";

import messages from "@/i18n/langs/en.json";

import {
  APIError,
  internalToolErrorMessage,
  shouldRetryAPIRequest,
  toAPIError,
  unwrapApiResponse,
} from "./api";
import {
  AuthClientError,
  isMemberError,
  isUnauthorizedError,
  toAuthClientError,
} from "./auth";
import { ClientOperationError } from "./client";
import { userErrorFromThrown, userErrorMessage } from "./user-safe";

describe("API request retries", () => {
  test.each([429, 500, 503])("retries transient API status %i", (status) => {
    expect(
      shouldRetryAPIRequest(
        0,
        new APIError({ message: "Transient failure", status }),
      ),
    ).toBe(true);
  });

  test.each([400, 401, 403, 404, 422])(
    "does not retry permanent API status %i",
    (status) => {
      expect(
        shouldRetryAPIRequest(
          0,
          new APIError({ message: "Permanent failure", status }),
        ),
      ).toBe(false);
    },
  );

  test("retries unknown transport errors but stops at the retry limit", () => {
    const transportError = new TypeError("Network unavailable");

    expect(shouldRetryAPIRequest(2, transportError)).toBe(true);
    expect(shouldRetryAPIRequest(3, transportError)).toBe(false);
  });

  test.each([
    ["network", true],
    ["timeout", true],
    ["aborted", false],
  ] as const)(
    "handles %s transport retryability",
    (transportKind, expected) => {
      const error = new APIError({
        message: "Transport failure",
        status: 0,
        transportKind,
      });

      expect(shouldRetryAPIRequest(0, error)).toBe(expected);
    },
  );
});

describe("user-visible transport and client failures", () => {
  test.each([
    ["network", messages.common.networkError],
    ["timeout", messages.transportErrors.timeout],
  ] as const)("localizes a %s transport failure", (kind, expected) => {
    try {
      unwrapApiResponse({
        data: null,
        error: {
          kind,
          cause: new TypeError("private browser detail"),
          status: 0,
          value: null,
        },
      });
      throw new TypeError("Expected transport failure");
    } catch (error) {
      expect(APIError.is(error)).toBe(true);
      expect(userErrorFromThrown(error, "Fallback")).toBe(expected);
    }
  });

  test("keeps an expected client refusal safe for display", () => {
    const error = new ClientOperationError({
      action: "upload-version",
      message: "Choose a file with the same file type.",
    });
    expect(userErrorFromThrown(error, "Version upload failed")).toBe(
      error.message,
    );
  });

  test("hides an internal client operation message", () => {
    const error = new ClientOperationError({
      action: "prepare-file-upload",
      message: "Prepared upload referenced an unknown file",
    });

    expect(userErrorFromThrown(error, "Upload failed")).toBe("Upload failed");
  });
});

describe("toAPIError", () => {
  test("member cleanup contention uses the shared localized retry message", () => {
    const error = toAPIError({
      status: 409,
      value: {
        code: "member_removal_busy",
        retryable: true,
        message: "Private transport detail",
      },
    });
    expect(error.message).toBe(
      "Other work is in progress. Please try again shortly.",
    );
  });

  test("explains how to preserve a file property's type", () => {
    const error = toAPIError({
      status: 422,
      value: {
        code: FILE_PROPERTY_TYPE_IMMUTABLE_CODE,
        message: "Raw property refusal",
      },
    });

    expect(error.message).toBe(
      "File property types cannot be changed. Keep the existing type; create a custom property for other values.",
    );
    expect(userErrorFromThrown(error, "Fallback")).toBe(error.message);
    expect(shouldRetryAPIRequest(0, error)).toBe(false);
  });

  test("explains a file the upload scan refused", () => {
    const error = toAPIError({
      status: 422,
      value: {
        code: API_FILE_SECURITY_REJECTED_ERROR_CODE,
        hint: "Raw hint",
        issues: [],
        message: "Raw scan refusal",
      },
    });

    expect(error.message).toBe(messages.errors.apiCodes.fileSecurityRejected);
    expect(userErrorFromThrown(error, "Fallback")).toBe(error.message);
    expect(shouldRetryAPIRequest(0, error)).toBe(false);
  });

  test.each([
    [
      "matter_contact_capacity_reached",
      messages.errors.apiCodes.matterContactCapacityReached,
    ],
    [
      "matter_contact_capacity_exceeded",
      messages.errors.apiCodes.matterContactCapacityExceeded,
    ],
  ])("localizes matter contact capacity code %s", (code, expected) => {
    const error = toAPIError({
      status: 422,
      value: { code, message: "Raw capacity refusal", retryable: false },
    });
    expect(error.code).toBe(code);
    expect(error.message).toBe(expected);
    expect(error.rawMessage).toBe("Raw capacity refusal");
    expect(shouldRetryAPIRequest(0, error)).toBe(false);
  });
  test.each(Object.values(HOSTED_CHECKOUT_REFUSAL_CODE))(
    "shows the localized hosted checkout refusal %s",
    (code) => {
      const error = toAPIError({
        status: 409,
        value: { code, message: "Raw checkout refusal" },
      });
      const message = userErrorFromThrown(error, "fallback");
      expect(message).not.toBe("fallback");
      expect(message).not.toBe("Raw checkout refusal");
      expect(Object.values(messages.errors.apiCodes)).toContain(message);
    },
  );
  test("localizes string payloads by status and preserves the raw message", () => {
    const error = toAPIError({
      status: 400,
      value: "Bad request",
    });

    expect(APIError.is(error)).toBe(true);
    expect(error.message).toBe("The request could not be completed.");
    expect(error.rawMessage).toBe("Bad request");
  });

  test("localizes validation payloads and preserves serialized details", () => {
    const error = toAPIError({
      status: 422,
      value: {
        type: "validation",
        on: "body",
        summary: "Invalid request",
      },
    });

    expect(error.code).toBe("validation");
    expect(error.message).toBe("Please check the request and try again.");
    expect(error.rawMessage).toContain('"type":"validation"');
    expect(error.rawMessage).toContain('"on":"body"');
  });

  test("localizes uncoded object payloads by status", () => {
    const error = toAPIError({
      status: 404,
      value: {
        message: "Not found",
      },
    });

    expect(error.message).toBe("We could not find what you requested.");
    expect(error.rawMessage).toBe("Not found");
  });

  test("localizes known object codes", () => {
    const error = toAPIError({
      status: 403,
      value: {
        code: "forbidden",
        message: "Forbidden",
      },
    });

    expect(error.code).toBe("forbidden");
    expect(error.message).toBe("You do not have permission to do this.");
    expect(error.rawMessage).toBe("Forbidden");
  });

  test.each([
    [
      "deepl_key_rejected",
      "The stored DeepL key was rejected. Replace it in organization settings.",
    ],
    [
      "deepl_quota_exceeded",
      "The DeepL character quota for this organization has been used up.",
    ],
    ["provider_key_rejected", "The provider rejected the API key."],
    [
      "provider_rate_limited",
      "The provider rate limit was reached. Try again shortly.",
    ],
  ])("localizes the known provider code %s", (code, expected) => {
    const error = toAPIError({
      status: 400,
      value: { code, message: "Raw provider error" },
    });

    expect(error.message).toBe(expected);
    expect(error.rawMessage).toBe("Raw provider error");
  });

  test("localizes an unreachable skill source instead of the generic 400", () => {
    const error = toAPIError({
      status: 400,
      value: {
        code: "skill_source_unreachable",
        message: "Skill source returned HTTP 403",
      },
    });

    expect(error.message).toBe(
      "The skill source could not be loaded. Check that the link points to a public GitHub repository, or try again later.",
    );
    expect(error.rawMessage).toBe("Skill source returned HTTP 403");
  });

  test.each([
    [
      "legal_source_entity_limit_reached",
      "This matter has reached its item limit, so the document could not be created.",
    ],
    [
      "legal_source_file_property_missing",
      "This matter is missing a file property, so the document could not be created.",
    ],
  ])("localizes the legal-source creation code %s", (code, expected) => {
    const error = toAPIError({
      status: 422,
      value: { code, message: "Raw legal-source creation error" },
    });

    expect(error.message).toBe(expected);
    expect(error.rawMessage).toBe("Raw legal-source creation error");
  });

  test.each([
    ["account_deletion_otp_invalid", "Invalid verification code."],
    [
      "account_deletion_otp_expired",
      "The verification code has expired. Request a new code.",
    ],
  ])("localizes the account deletion code %s", (code, expected) => {
    const error = toAPIError({
      status: 400,
      value: { code, message: "Raw verification error" },
    });

    expect(error.message).toBe(expected);
    expect(error.rawMessage).toBe("Raw verification error");
  });

  test.each([
    [
      "account_deletion_task_reassignment_invalid",
      "Review every active task reassignment. Each target must be another person who can open the task's matter and is not already assigned.",
    ],
    [
      "account_deletion_task_reassignment_limit_exceeded",
      "Too many active task assignments must be reassigned. Complete or reassign some tasks before deleting your account.",
    ],
  ])("localizes the task reassignment code %s", (code, expected) => {
    const error = toAPIError({
      status: 400,
      value: { code, message: "Raw task reassignment error" },
    });

    expect(error.message).toBe(expected);
    expect(error.rawMessage).toBe("Raw task reassignment error");
  });

  test.each([
    [
      "account_deletion_sole_owner",
      "Transfer ownership or delete organizations you solely own before deleting your account.",
    ],
    [
      "ai_config_provider_invalid",
      "The AI provider configuration is invalid. Check the provider settings.",
    ],
    [
      "ai_config_model_invalid",
      "The AI model configuration is invalid. Check the selected models.",
    ],
    [
      "ai_config_provider_validation_failed",
      "AI setup wasn’t saved. Check that the key belongs to the selected provider and has access to the chosen model. Paste the full API key and try again.",
    ],
    [
      "ai_config_decision_invalid",
      "The decision model configuration is invalid. Check the provider and model.",
    ],
    [
      "ai_config_decision_validation_failed",
      "The decision model rejected the configuration. Check the API key and model.",
    ],
  ])("localizes the actionable configuration code %s", (code, expected) => {
    const error = toAPIError({
      status: 400,
      value: { code, message: "Raw configuration error" },
    });

    expect(error.message).toBe(expected);
  });

  test("keeps a temporary provider failure distinct from an invalid credential", () => {
    const error = toAPIError({
      status: 502,
      value: {
        code: "ai_config_provider_unavailable",
        message: "Raw provider error",
      },
    });
    expect(userErrorFromThrown(error, "Failed")).toBe(
      "AI setup wasn’t saved. We couldn’t reach the provider or it’s busy. Wait a moment and try again.",
    );
  });

  test("localizes malformed empty payloads by status", () => {
    const error = toAPIError({
      status: 502,
      value: null,
    });

    expect(error.message).toBe(
      "The service is temporarily unavailable. Please try again.",
    );
    expect(error.rawMessage).toBeUndefined();
  });

  test("does not label uncoded payment-required responses as usage limits", () => {
    const error = toAPIError({
      status: 402,
      value: {
        message: "The configured AI provider rejected the request.",
      },
    });

    expect(error.message).toBe("The request failed. Please try again.");
  });

  test("localizes payment-required responses with a usage-limit reason", () => {
    const value = {
      message: "Usage limit exceeded",
      reason: "usage_limit_exceeded",
    };
    const error = toAPIError({ status: 402, value });

    expect(error.message).toBe("Usage limit reached.");
  });
});

describe("unwrapApiResponse", () => {
  test("returns the payload when there is no error", () => {
    const payload = { id: "abc", value: 1 };

    expect(unwrapApiResponse({ data: payload, error: null })).toBe(payload);
  });

  test("preserves a nullable success payload", () => {
    expect(unwrapApiResponse({ data: null, error: null })).toBeNull();
  });

  test("throws a localized APIError when the response carries an error", () => {
    expect(() =>
      unwrapApiResponse({
        data: null,
        error: { status: 403, value: { code: "forbidden", message: "no" } },
      }),
    ).toThrow(APIError);

    try {
      unwrapApiResponse({
        data: null,
        error: { status: 403, value: { code: "forbidden", message: "no" } },
      });
    } catch (error) {
      expect(APIError.is(error)).toBe(true);
      if (APIError.is(error)) {
        expect(error.message).toBe("You do not have permission to do this.");
      }
    }
  });

  test("normalizes an untyped transport error at the client boundary", () => {
    expect(() =>
      unwrapApiResponse({
        data: null,
        error: { status: 401, value: { private: "discard me" } },
      }),
    ).toThrow(
      new APIError({
        status: 401,
        message: "Please sign in again.",
      }),
    );
  });
});

describe("userErrorMessage", () => {
  test("hides 5xx details behind the fallback", () => {
    expect(
      userErrorMessage(
        {
          status: 500,
          value: "Internal details",
        },
        "Something went wrong",
      ),
    ).toBe("Something went wrong");
  });

  test("uses fallback for uncoded 4xx messages", () => {
    expect(
      userErrorMessage(
        {
          status: 400,
          value: "Missing field",
        },
        "Something went wrong",
      ),
    ).toBe("Something went wrong");
  });

  test("shows localized coded 4xx messages", () => {
    expect(
      userErrorMessage(
        {
          status: 403,
          value: {
            code: "forbidden",
            message: "Forbidden",
          },
        },
        "Something went wrong",
      ),
    ).toBe("You do not have permission to do this.");
  });

  test.each(["entitlement_inactive", "no_entitlement", "usage_limit_exceeded"])(
    "shows localized structured usage rejection %s",
    (reason) => {
      const value = {
        message: "Raw usage rejection",
        reason,
      };

      expect(
        userErrorMessage(
          {
            status: 402,
            value,
          },
          "Something went wrong",
        ),
      ).toBe("Usage limit reached.");
    },
  );

  test("uses fallback for unmapped coded 4xx messages", () => {
    expect(
      userErrorMessage(
        {
          status: 409,
          value: {
            code: "desktop_edit_session_taken_over",
            message: "Desktop edit session was taken over.",
          },
        },
        "Something went wrong",
      ),
    ).toBe("Something went wrong");
  });

  test("uses fallback for thrown uncoded API errors", () => {
    expect(
      userErrorFromThrown(
        new APIError({
          message: "Raw message",
          status: 400,
        }),
        "Something went wrong",
      ),
    ).toBe("Something went wrong");
  });

  test("uses fallback for thrown unmapped API error codes", () => {
    expect(
      userErrorFromThrown(
        new APIError({
          code: "desktop_edit_session_taken_over",
          message: "The request conflicts with the current state.",
          status: 409,
        }),
        "Something went wrong",
      ),
    ).toBe("Something went wrong");
  });

  test("shows localized coded thrown API errors", () => {
    expect(
      userErrorFromThrown(
        new APIError({
          code: "usage_limit_exceeded",
          message: "Usage limit reached.",
          status: 402,
        }),
        "Something went wrong",
      ),
    ).toBe("Usage limit reached.");
  });

  test("shows localized thrown auth client errors", () => {
    expect(
      userErrorFromThrown(
        new AuthClientError({
          code: "YOU_ARE_NOT_A_MEMBER_OF_THIS_ORGANIZATION",
          message: "You are not a member of this organization.",
          status: 403,
          statusText: "Forbidden",
        }),
        "Something went wrong",
      ),
    ).toBe("You are not a member of this organization.");
  });
});

describe("internalToolErrorMessage", () => {
  test("preserves allowlisted structural repair diagnostics", () => {
    const error = toAPIError({
      status: 422,
      value: {
        code: "legal_source_structural_repair_required",
        message: "Structural repair required: section heading is missing",
      },
    });

    expect(internalToolErrorMessage(error)).toBe(
      "Structural repair required: section heading is missing",
    );
  });

  test("does not expose raw messages for other errors", () => {
    const error = toAPIError({
      status: 422,
      value: {
        code: "unexpected_internal_detail",
        message: "Sensitive raw detail",
      },
    });

    expect(internalToolErrorMessage(error)).toBe(
      "Please check the request and try again.",
    );
  });
});

describe("toAuthClientError", () => {
  test("returns AuthClientError when code is absent", () => {
    const error = toAuthClientError({
      status: 400,
      statusText: "Bad Request",
    });

    expect(AuthClientError.is(error)).toBe(true);
    expect(error.message).toBe("The request could not be completed.");
  });

  test("falls back to APIError for unknown codes", () => {
    const error = toAuthClientError({
      code: "SOMETHING_ELSE",
      message: "Unexpected",
      status: 401,
      statusText: "Unauthorized",
    });

    expect(APIError.is(error)).toBe(true);
    if (APIError.is(error)) {
      expect(error.message).toBe("Please sign in again.");
      expect(error.rawMessage).toBe("Unexpected");
    }
  });

  test.each([
    [
      "DISPOSABLE_EMAIL_NOT_ALLOWED",
      "Temporary email addresses are not allowed. Use a permanent email address.",
    ],
    [
      "YOU_ARE_NOT_A_MEMBER_OF_THIS_ORGANIZATION",
      "You are not a member of this organization.",
    ],
    [
      "USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION",
      messages.errors.apiCodes.alreadyOrganizationMember,
    ],
    [
      "USER_IS_ALREADY_INVITED_TO_THIS_ORGANIZATION",
      messages.errors.apiCodes.invitationAlreadyPending,
    ],
    [
      "INVITATION_LIMIT_REACHED",
      messages.errors.apiCodes.invitationLimitReached,
    ],
    [
      "YOU_ARE_NOT_ALLOWED_TO_INVITE_USER_WITH_THIS_ROLE",
      messages.errors.apiCodes.invitationRoleNotAllowed,
    ],
  ])("localizes the known auth client code %s", (code, expected) => {
    const error = toAuthClientError({
      code,
      message: "Raw auth error",
      status: 403,
      statusText: "Forbidden",
    });

    expect(AuthClientError.is(error)).toBe(true);
    expect(error.message).toBe(expected);
  });

  test("every organization code has a message of its own", () => {
    const codes = Object.keys(organizationClient().$ERROR_CODES);

    expect(codes.length).toBeGreaterThan(0);
    for (const code of codes) {
      const error = toAuthClientError({
        code,
        message: "Raw auth error",
        status: 400,
        statusText: "Bad Request",
      });

      expect({ code, known: AuthClientError.is(error) }).toEqual({
        code,
        known: true,
      });
    }
  });
});

describe("error predicates", () => {
  test("isMemberError matches the membership auth code only", () => {
    const memberError = new AuthClientError({
      code: "YOU_ARE_NOT_A_MEMBER_OF_THIS_ORGANIZATION",
      message: "No membership",
      status: 403,
      statusText: "Forbidden",
    });
    const otherError = new AuthClientError({
      message: "Other",
      status: 403,
      statusText: "Forbidden",
    });

    expect(isMemberError(memberError)).toBe(true);
    expect(isMemberError(otherError)).toBe(false);
  });

  test("isUnauthorizedError matches API and auth 401 errors", () => {
    const apiError = new APIError({
      message: "Unauthorized",
      status: 401,
    });
    const authError = new AuthClientError({
      message: "Unauthorized",
      status: 401,
      statusText: "Unauthorized",
    });
    const forbidden = new APIError({
      message: "Forbidden",
      status: 403,
    });

    expect(isUnauthorizedError(apiError)).toBe(true);
    expect(isUnauthorizedError(authError)).toBe(true);
    expect(isUnauthorizedError(forbidden)).toBe(false);
  });
});

test.each([
  [
    { line: "changed", netAmountMinor: 14_949, currency: "EUR" },
    "This line can be at most €149.49 before tax. With more, the credit notes would exceed the original invoice.",
  ],
  [
    { line: "last", netAmountMinor: 14_949, currency: "EUR" },
    "The last credited line can be at most €149.49 before tax. With more, the credit notes would exceed the original invoice.",
  ],
  [
    { line: "last", netAmountMinor: 0, currency: "EUR" },
    "The credit notes already use up the total of the original invoice, so nothing more can be credited.",
  ],
  [
    undefined,
    "Together, the credit notes would come to more than the original invoice.",
  ],
])(
  "a credit note over its original's total says what fits: %j",
  (creditLimit, message) => {
    const error = toAPIError({
      status: 422,
      value: {
        code: CREDIT_NOTE_EXCEEDS_ORIGINAL_CODE,
        message: "Credit notes together cannot exceed their original invoice",
        ...(creditLimit && { creditLimit }),
      },
    });
    expect(error.message).toBe(message);
  },
);

test.each([
  [
    { code: "document_type_former_name_taken", documentTypeName: "Tenancy" },
    "The document type “Tenancy” had this name before, and documents may still use it. Choose a different name.",
  ],
  [
    { code: "document_type_name_taken", documentTypeName: "Tenancy" },
    "A document type with this name already exists. Choose a different name.",
  ],
  [
    { code: "document_type_former_names_full" },
    "This document type can’t take another new name. Use one of its earlier names, or create a new type.",
  ],
])("a refused document type name says why: %j", (refusal, message) => {
  const error = toAPIError({
    status: 409,
    value: { ...refusal, message: "Server wording" },
  });
  expect(error.message).toBe(message);
});

test("clause directive refusal is localized and never retried", () => {
  const error = toAPIError({
    status: 422,
    value: {
      code: CLAUSE_DIRECTIVES_INVALID_CODE,
      message: "Clause slot @clause:Terms has invalid directives.",
    },
  });
  expect(error.code).toBe(CLAUSE_DIRECTIVES_INVALID_CODE);
  expect(error.message).toBe(
    "A linked clause has invalid directives. Correct the clause before filling the template.",
  );
  expect(error.rawMessage).toContain("@clause:Terms");
  expect(shouldRetryAPIRequest(0, error)).toBe(false);
});

test("clause directive refusal names the slot and linked clause", () => {
  const error = toAPIError({
    status: 422,
    value: {
      code: CLAUSE_DIRECTIVES_INVALID_CODE,
      message: "Invalid clause directives",
      clause: { slotKey: "@clause:Terms", id: "cl_1", name: "Payment terms" },
      hint: "Open the clause editor and correct paragraph 2.",
      retryable: false,
    },
  });
  expect(error.message).toBe(
    "Clause Payment terms in slot @clause:Terms has invalid directives. Open the clause editor, correct the named paragraphs, and fill the template again.",
  );
  expect(shouldRetryAPIRequest(0, error)).toBe(false);
});

test("a fill override refusal points to the current override without an empty identifier", () => {
  const error = toAPIError({
    status: 422,
    value: {
      code: CLAUSE_DIRECTIVES_INVALID_CODE,
      message: "Invalid clause directives",
      clause: {
        slotKey: "@clause:Terms",
        name: "Payment terms",
        resolution: "override",
      },
    },
  });
  expect(error.message).toBe(
    "The override for clause Payment terms in slot @clause:Terms has invalid directives. Correct this fill’s override before filling again.",
  );
  expect(error.message).not.toContain("()");
  expect(shouldRetryAPIRequest(0, error)).toBe(false);
});
