import { describe, expect, test } from "bun:test";

import { Temporal } from "@stll/time";

import {
  classifyTurnFailure,
  readableCodexMessage,
  sessionLossOf,
  usageLimitResetsAt,
} from "./errors";

/** 2026-10-01T00:00:00Z, before every reset below but the stale one. */
const NOW = Temporal.Instant.from("2026-10-01T00:00:00Z");

const usageLimit = {
  message: "You've hit your usage limit.",
  codexErrorInfo: "usageLimitExceeded",
  additionalDetails: null,
} as const;

const exhaustedUntil = (resetsAt: number) => ({
  limitId: "codex",
  primary: { usedPercent: 100, resetsAt },
  secondary: null,
});

describe("Codex turn failures", () => {
  test("a usage limit carries the time its exhausted window resets", () => {
    expect(
      classifyTurnFailure({
        error: usageLimit,
        rateLimits: exhaustedUntil(1_793_196_000),
        now: NOW,
      }),
    ).toEqual({
      type: "usage_limit",
      message: usageLimit.message,
      resetsAt: "2026-10-28T14:00:00.000Z",
    });
  });

  test("a reset time past the date range is reported as unknown, not thrown", () => {
    expect(
      classifyTurnFailure({
        error: usageLimit,
        rateLimits: exhaustedUntil(1e300),
        now: NOW,
      }),
    ).toEqual({
      type: "usage_limit",
      message: usageLimit.message,
      resetsAt: null,
    });
  });

  test("a Sharing allowance reported as a stream disconnect is a usage limit with no known reset", () => {
    const message =
      "stream disconnected before completion: The ChatGPT user has reached their Subscription Sharing usage limit. Ask the user to try again after their usage limit resets or use an API key instead.";
    expect(
      classifyTurnFailure({
        error: {
          message,
          codexErrorInfo: {
            responseStreamDisconnected: { httpStatusCode: null },
          },
        },
        rateLimits: exhaustedUntil(1_793_196_000),
        now: NOW,
      }),
    ).toEqual({ type: "usage_limit", message, resetsAt: null });
  });

  test("a model at capacity is its own failure, apart from a usage limit", () => {
    const message =
      "Selected model is at capacity. Please try a different model.";
    expect(
      classifyTurnFailure({
        error: { message, codexErrorInfo: "serverOverloaded" },
        // An exhausted allowance does not make capacity a usage limit.
        rateLimits: exhaustedUntil(1_793_196_000),
        now: NOW,
      }),
    ).toEqual({ type: "model_at_capacity", message });
  });

  test("any other stream disconnect stays a provider error", () => {
    const message = "stream disconnected before completion: connection reset";
    expect(
      classifyTurnFailure({
        error: {
          message,
          codexErrorInfo: {
            responseStreamDisconnected: { httpStatusCode: null },
          },
        },
        rateLimits: null,
        now: NOW,
      }),
    ).toEqual({
      type: "provider_error",
      message,
      code: "responseStreamDisconnected",
    });
  });

  test("a window whose reset has passed limits nothing, so the reset is unknown", () => {
    expect(
      classifyTurnFailure({
        error: usageLimit,
        rateLimits: exhaustedUntil(1_793_196_000),
        now: Temporal.Instant.from("2026-11-01T00:00:00Z"),
      }),
    ).toEqual({
      type: "usage_limit",
      message: usageLimit.message,
      resetsAt: null,
    });
  });

  test("the latest reset of the exhausted windows wins; a window in use does not count", () => {
    expect(
      usageLimitResetsAt(
        {
          limitId: "codex",
          primary: { usedPercent: 100, resetsAt: 1_793_196_000 },
          secondary: { usedPercent: 100, resetsAt: 1_793_700_000 },
        },
        NOW,
      ),
    ).toBe(new Date(1_793_700_000 * 1000).toISOString());
    expect(
      usageLimitResetsAt(
        {
          limitId: "codex",
          primary: { usedPercent: 99, resetsAt: 1_793_196_000 },
          secondary: null,
        },
        NOW,
      ),
    ).toBeNull();
  });

  test("a refused credential worded only in its text needs a new sign-in", () => {
    for (const message of [
      "unexpected status 401 Unauthorized: Missing bearer or basic authentication",
      "Your access token could not be refreshed because your refresh token was revoked.",
      "Provided authentication token is expired. Please try signing in again. (access token expired)",
      "invalid api key",
    ]) {
      expect(
        classifyTurnFailure({
          error: {
            message,
            codexErrorInfo: {
              responseStreamDisconnected: { httpStatusCode: null },
            },
          },
          rateLimits: null,
          now: NOW,
        }),
      ).toEqual({ type: "auth_required", message });
    }
  });

  test("the provider's JSON error reads as its own message", () => {
    const envelope = JSON.stringify({
      type: "error",
      status: 400,
      error: {
        type: "invalid_request_error",
        message: "The model does not support image input.",
        code: null,
      },
    });
    expect(
      classifyTurnFailure({
        error: { message: envelope, codexErrorInfo: "badRequest" },
        rateLimits: null,
        now: NOW,
      }),
    ).toEqual({
      type: "provider_error",
      message: "The model does not support image input.",
      code: "badRequest",
    });
  });

  test.each([
    {
      status: 400,
      type: "invalid_request_error",
      expected: {
        type: "provider_error",
        code: "invalid_conversation_history",
      },
    },
    {
      status: 401,
      type: "authentication_error",
      expected: { type: "auth_required" },
    },
  ])(
    "retains the provider status and history code when unwrapping $status",
    ({ status, type, expected }) => {
      const message = JSON.stringify({
        type: "error",
        status,
        error: {
          type,
          message: "Request rejected.",
          code: "invalid_conversation_history",
        },
      });
      expect(
        classifyTurnFailure({
          error: { message, codexErrorInfo: "other" },
          rateLimits: null,
          now: NOW,
        }),
      ).toMatchObject(expected);
    },
  );

  test("text that only looks like a JSON error stays as it is", () => {
    for (const message of [
      JSON.stringify({
        type: "error",
        status: 200,
        error: { type: "server_error", message: "x" },
      }),
      JSON.stringify({
        type: "error",
        status: 500,
        error: { type: "server_error", message: " " },
      }),
      JSON.stringify({
        type: "error",
        status: 500,
        extra: 1,
        error: { type: "server_error", message: "x" },
      }),
      JSON.stringify({
        type: "error",
        status: 500,
        error: { type: "made_up", message: "x" },
      }),
      "{not json",
    ]) {
      expect(readableCodexMessage(message)).toBe(message);
    }
  });

  test("a configuration load that lost the run's folder, and an unreachable workspace lookup, say what to do", () => {
    expect(
      readableCodexMessage(
        "failed to load configuration: No such file or directory (os error 2)",
      ),
    ).toContain("the run's folder was deleted or replaced");
    expect(
      readableCodexMessage("failed to load configuration: invalid TOML"),
    ).toBe("failed to load configuration: invalid TOML");
    expect(
      readableCodexMessage("workspace routing discovery failed"),
    ).toContain("Codex cannot reach chatgpt.com");
  });

  test("a gateway spend limit is a usage limit that preserves its guidance without a plan reset", () => {
    const message =
      "Your organization has reached its gateway spend limit. Contact your administrator to raise the limit.";
    expect(
      classifyTurnFailure({
        error: {
          message,
          codexErrorInfo: "gatewaySpendLimitExceeded",
        },
        rateLimits: exhaustedUntil(1_793_196_000),
        now: NOW,
      }),
    ).toEqual({
      type: "usage_limit",
      message,
      resetsAt: null,
    });
  });

  test("recognizes encrypted history rejection as a recoverable provider error", () => {
    const failure = classifyTurnFailure({
      error: {
        message: "invalid_encrypted_content: could not decrypt history",
        codexErrorInfo: "invalid_encrypted_content",
      },
      rateLimits: null,
      now: NOW,
    });
    expect(failure).toEqual({
      type: "provider_error",
      message:
        "Codex could not verify this session's encrypted conversation history. Send another message to continue in a fresh session with the visible conversation history.",
      code: "invalid_encrypted_content",
    });
  });

  test.each([
    {
      failed: "a refused encrypted history",
      error: {
        message: "invalid_encrypted_content: could not decrypt history",
        codexErrorInfo: "other",
      },
      lost: "session_not_saved",
    },
    {
      // The shape the provider sends, with the code in its JSON alone.
      failed: "a refused encrypted history in the provider's JSON",
      error: {
        message: JSON.stringify({
          error: {
            type: "invalid_request_error",
            code: "invalid_encrypted_content",
            message: "Encrypted content could not be decrypted or parsed.",
          },
          headers: {},
          status: 400,
        }),
        codexErrorInfo: "other",
      },
      lost: "session_not_saved",
    },
    {
      failed: "an error whose text quotes that code",
      error: {
        message:
          'The page says "invalid_encrypted_content: could not decrypt history".',
        codexErrorInfo: "other",
      },
      lost: null,
    },
    {
      failed: "another JSON error whose message quotes that code",
      error: {
        message: JSON.stringify({
          error: {
            code: "context_too_long",
            message: "Too long near invalid_encrypted_content.",
          },
        }),
        codexErrorInfo: "other",
      },
      lost: null,
    },
    {
      failed: "a longer code that starts the same",
      error: {
        message: "invalid_encrypted_content_type: unsupported attachment",
        codexErrorInfo: "other",
      },
      lost: null,
    },
    { failed: "a usage limit", error: usageLimit, lost: null },
    {
      failed: "a refused sign-in",
      error: { message: "Sign in again.", codexErrorInfo: "unauthorized" },
      lost: null,
    },
    {
      failed: "a model at capacity",
      error: { message: "Try later.", codexErrorInfo: "serverOverloaded" },
      lost: null,
    },
    {
      failed: "an error this build does not know",
      error: { message: "Something new.", codexErrorInfo: "madeUp" },
      lost: null,
    },
    { failed: "no error at all", error: null, lost: null },
  ] as const)(
    "whether the thread is lost after $failed: $lost",
    ({ error, lost }) => {
      expect(
        sessionLossOf(
          classifyTurnFailure({ error, rateLimits: null, now: NOW }),
        ),
      ).toBe(lost);
    },
  );
});
