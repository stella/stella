import { Result } from "better-result";
import { expect, test } from "bun:test";

import { REQUEST_OUT_OF_TIME_CODE } from "@stll/api-contract/refusal-constants";

import en from "@/i18n/langs/en.json";
import { APIError, toAPIError } from "@/lib/errors/api";
import { toAuthClientError } from "@/lib/errors/auth";
import { userErrorFromThrown } from "@/lib/errors/user-safe";

const FALLBACK = "Fallback";

const refusal = () =>
  toAuthClientError({
    code: "USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION",
    message: "User is already a member of this organization",
    status: 400,
    statusText: "Bad Request",
  });

test("a typed error shows its own message", () => {
  expect(userErrorFromThrown(refusal(), FALLBACK)).toBe(
    en.errors.apiCodes.alreadyOrganizationMember,
  );
});

test("a typed error caught by Result.tryPromise keeps its message", async () => {
  const result = await Result.tryPromise(async () => {
    await Promise.resolve();
    throw refusal();
  });
  if (!Result.isError(result)) {
    throw new TypeError("Expected the call to fail");
  }
  expect(userErrorFromThrown(result.error, FALLBACK)).toBe(
    en.errors.apiCodes.alreadyOrganizationMember,
  );
});

test("an untyped failure caught the same way keeps the caller's fallback", async () => {
  const result = await Result.tryPromise(async () => {
    await Promise.resolve();
    throw new TypeError("internal detail");
  });
  if (!Result.isError(result)) {
    throw new TypeError("Expected the call to fail");
  }
  expect(userErrorFromThrown(result.error, FALLBACK)).toBe(FALLBACK);
});

test("a request that ran out of time says so instead of the caller's fallback", () => {
  expect(
    userErrorFromThrown(
      toAPIError({
        status: 503,
        value: {
          code: REQUEST_OUT_OF_TIME_CODE,
          message: "The request ran out of time before it was done.",
        },
      }),
      FALLBACK,
    ),
  ).toBe(en.transportErrors.timeout);
});

test.each([
  { reads: "itself", transportKind: "network" },
  { reads: "itself", transportKind: "timeout" },
  { reads: "fallback", transportKind: "protocol" },
  { reads: "fallback", transportKind: "aborted" },
] as const)(
  "a caught $transportKind failure reads as $reads",
  async ({ reads, transportKind }) => {
    const failure = new APIError({
      message: "The transport's own message",
      status: 0,
      transportKind,
    });
    const result = await Result.tryPromise(async () => {
      await Promise.resolve();
      throw failure;
    });
    if (!Result.isError(result)) {
      throw new TypeError("Expected the call to fail");
    }
    expect(userErrorFromThrown(result.error, FALLBACK)).toBe(
      reads === "itself" ? failure.message : FALLBACK,
    );
  },
);

test.each([
  {
    status: 409,
    code: "mcp_oauth_registration_refused",
    message: en.errors.apiCodes.mcpOAuthRegistrationRefused,
  },
  {
    status: 409,
    code: "mcp_oauth_redirect_uri_refused",
    message: en.errors.apiCodes.mcpOAuthRedirectUriRefused,
  },
  {
    status: 409,
    code: "mcp_oauth_client_auth_unsupported",
    message: en.errors.apiCodes.mcpOAuthClientAuthUnsupported,
  },
  {
    status: 409,
    code: "mcp_oauth_code_grant_unsupported",
    message: en.errors.apiCodes.mcpOAuthCodeGrantUnsupported,
  },
  {
    status: 502,
    code: "mcp_oauth_client_metadata_rejected",
    message: en.errors.apiCodes.mcpOAuthClientMetadataRejected,
  },
  {
    status: 502,
    code: "mcp_oauth_registration_unusable",
    message: en.errors.apiCodes.mcpOAuthRegistrationAnswerUnusable,
  },
  {
    status: 502,
    code: "mcp_oauth_binding_invalid",
    message: en.errors.apiCodes.mcpOAuthBindingInvalid,
  },
  // An outage keeps the caller's wording, which says to try again.
  { status: 502, code: "upstream_unavailable", message: FALLBACK },
])("a failed connector registration says what to do: $code", (failure) => {
  const error = toAPIError({
    status: failure.status,
    value: { code: failure.code, message: "Server wording" },
  });
  expect(userErrorFromThrown(error, FALLBACK)).toBe(failure.message);
});

test("a request that was called off keeps the caller's words", () => {
  const failure = toAPIError({
    status: 0,
    value: null,
    kind: "aborted",
    cause: null,
  });
  expect(userErrorFromThrown(failure, FALLBACK)).toBe(FALLBACK);
});
