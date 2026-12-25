import { defaultKeyHasher } from "@better-auth/api-key";
import { panic } from "better-result";
import { afterEach, expect, mock, test } from "bun:test";
import { DrizzleQueryError } from "drizzle-orm";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { captureError, resetCaptureWindows } from "@/api/lib/analytics/capture";
import {
  resetAnalyticsForTesting,
  setAnalyticsForTesting,
} from "@/api/lib/analytics/client";
import { API_KEY_REFUSAL_REASON } from "@/api/lib/auth/api-key-refusal-log";
import { verifyApiKeyOutcome } from "@/api/lib/auth/api-key-verification";
import {
  DESKTOP_REGISTRY_KEY_CONFIG,
  DESKTOP_REGISTRY_KEY_PREFIX,
} from "@/api/lib/business-registries/desktop/config";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

afterEach(() => {
  resetAnalyticsForTesting();
  resetCaptureWindows();
});

const PRESENTED_KEY = `${DESKTOP_REGISTRY_KEY_PREFIX}0123456789abcdef0123456789abcdef`;
const PRESENTED_START = PRESENTED_KEY.slice(0, 14);
const NOW_MS = Date.parse("2026-12-24T12:00:00.000Z");

type ConfirmationRow = { enabled: boolean; expiresAt: Date | null };

const createFakeDb = (resolve: () => Promise<ConfirmationRow[]>) => {
  let calls = 0;
  const db: Parameters<typeof verifyApiKeyOutcome>[0]["db"] = {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => {
            calls += 1;
            return await resolve();
          },
        }),
      }),
    }),
  };
  return {
    db,
    get calls() {
      return calls;
    },
  };
};

const validResultKey = {
  id: "key-1",
  configId: DESKTOP_REGISTRY_KEY_CONFIG,
  name: "Workstation",
  start: `${DESKTOP_REGISTRY_KEY_PREFIX}012345`,
  prefix: DESKTOP_REGISTRY_KEY_PREFIX,
  referenceId: "user-1",
  refillInterval: null,
  refillAmount: null,
  lastRefillAt: null,
  enabled: true,
  rateLimitEnabled: true,
  rateLimitTimeWindow: 60_000,
  rateLimitMax: 60,
  requestCount: 1,
  remaining: null,
  lastRequest: new Date(NOW_MS),
  expiresAt: null,
  createdAt: new Date(NOW_MS),
  updatedAt: new Date(NOW_MS),
  permissions: null,
  metadata: null,
};

test("returns valid with the verified key and skips confirmation lookup", async () => {
  const fake = createFakeDb(async () => []);
  const outcome = await verifyApiKeyOutcome({
    configId: DESKTOP_REGISTRY_KEY_CONFIG,
    key: PRESENTED_KEY,
    verifyApiKey: () =>
      mock(async () => ({ valid: true, key: validResultKey, error: null })),
    db: fake.db,
    now: () => NOW_MS,
  });
  expect(outcome).toEqual({ status: "valid", key: validResultKey });
  expect(fake.calls).toBe(0);
});

test.each([
  { code: "KEY_NOT_FOUND", reason: API_KEY_REFUSAL_REASON.invalid },
  { code: "KEY_DISABLED", reason: API_KEY_REFUSAL_REASON.disabled },
  { code: "KEY_EXPIRED", reason: API_KEY_REFUSAL_REASON.expired },
])(
  "classifies certain refusal code $code without extra lookup",
  async ({ code, reason }) => {
    const fake = createFakeDb(async () => []);
    const outcome = await verifyApiKeyOutcome({
      configId: DESKTOP_REGISTRY_KEY_CONFIG,
      key: PRESENTED_KEY,
      verifyApiKey: () =>
        mock(async () => ({
          valid: false,
          key: null,
          error: { code, message: "refused" },
        })),
      db: fake.db,
      now: () => NOW_MS,
    });
    expect(outcome).toEqual({ status: "refused", reason });
    expect(fake.calls).toBe(0);
  },
);

test("refuses a key the plugin names but does not call valid", async () => {
  const outcome = await verifyApiKeyOutcome({
    configId: DESKTOP_REGISTRY_KEY_CONFIG,
    key: PRESENTED_KEY,
    verifyApiKey: () =>
      mock(async () => ({
        valid: false,
        key: { ...validResultKey, enabled: false },
        error: { code: "KEY_DISABLED", message: "refused" },
      })),
    db: createFakeDb(async () => []).db,
    now: () => NOW_MS,
  });
  expect(outcome).toEqual({
    status: "refused",
    reason: API_KEY_REFUSAL_REASON.disabled,
  });
});

test.each(["RATE_LIMITED", "RATE_LIMIT_EXCEEDED", "USAGE_EXCEEDED"])(
  "classifies limit code %s as limited without extra lookup and carries valid tryAgainIn",
  async (code) => {
    const fake = createFakeDb(async () => []);
    const outcome = await verifyApiKeyOutcome({
      configId: DESKTOP_REGISTRY_KEY_CONFIG,
      key: PRESENTED_KEY,
      verifyApiKey: () =>
        mock(async () => ({
          valid: false,
          key: null,
          error: {
            code,
            message: "limited",
            details: { tryAgainIn: 4500 },
          },
        })),
      db: fake.db,
      now: () => NOW_MS,
    });
    expect(outcome).toEqual({ status: "limited", retryAfterMs: 4500 });
    expect(fake.calls).toBe(0);
  },
);

test.each([
  undefined,
  null,
  {},
  { tryAgainIn: 0 },
  { tryAgainIn: -100 },
  { tryAgainIn: Number.NaN },
  { tryAgainIn: Number.POSITIVE_INFINITY },
  { tryAgainIn: "5000" },
])(
  "omits retryAfterMs when limit details are unusable: %o",
  async (details) => {
    const outcome = await verifyApiKeyOutcome({
      configId: DESKTOP_REGISTRY_KEY_CONFIG,
      key: PRESENTED_KEY,
      verifyApiKey: () =>
        mock(async () => ({
          valid: false,
          key: null,
          error: {
            code: "RATE_LIMITED",
            message: "limited",
            ...(details === undefined ? {} : { details }),
          },
        })),
      db: createFakeDb(async () => []).db,
      now: () => NOW_MS,
    });
    expect(outcome).toEqual({ status: "limited" });
  },
);

test.each([
  {
    code: "FAILED_TO_UPDATE_API_KEY",
    expectedCode: "FAILED_TO_UPDATE_API_KEY",
  },
  { code: "UNEXPECTED_CODE", expectedCode: "unknown" },
  { code: undefined, expectedCode: "unknown" },
  { code: PRESENTED_KEY, expectedCode: "unknown" },
  { code: PRESENTED_START, expectedCode: "unknown" },
  { code: `Bearer ${PRESENTED_KEY}`, expectedCode: "unknown" },
])(
  "classifies unknown or update failure code $code as undecided with closed plugin code or unknown",
  async ({ code, expectedCode }) => {
    const fake = createFakeDb(async () => []);
    const outcome = await verifyApiKeyOutcome({
      configId: DESKTOP_REGISTRY_KEY_CONFIG,
      key: PRESENTED_KEY,
      verifyApiKey: () =>
        mock(async () => ({
          valid: false,
          key: null,
          error:
            code === undefined
              ? null
              : { code, message: `secret ${PRESENTED_KEY}` },
        })),
      db: fake.db,
      now: () => NOW_MS,
    });
    expect(outcome.status).toBe("undecided");
    if (outcome.status === "undecided") {
      expect(outcome.cause).toMatchObject({
        _tag: "ApiKeyVerificationError",
        step: "answer",
        code: expectedCode,
        message: `Unexpected API key verification code: ${expectedCode}`,
      });
      const serialized = JSON.stringify(outcome.cause);
      expect(serialized).not.toContain(PRESENTED_KEY);
      expect(serialized).not.toContain(PRESENTED_START);
    }
    expect(fake.calls).toBe(0);
  },
);

test("maps key hash passed as error.code to unknown", async () => {
  const keyHash = await defaultKeyHasher(PRESENTED_KEY);
  const outcome = await verifyApiKeyOutcome({
    configId: DESKTOP_REGISTRY_KEY_CONFIG,
    key: PRESENTED_KEY,
    verifyApiKey: () =>
      mock(async () => ({
        valid: false,
        key: null,
        error: { code: keyHash, message: `secret ${keyHash}` },
      })),
    db: createFakeDb(async () => []).db,
    now: () => NOW_MS,
  });
  expect(outcome.status).toBe("undecided");
  if (outcome.status === "undecided") {
    expect(outcome.cause).toMatchObject({
      _tag: "ApiKeyVerificationError",
      step: "answer",
      code: "unknown",
    });
    expect(JSON.stringify(outcome.cause)).not.toContain(keyHash);
  }
});

test("classifies a rejected verifyApiKey call as undecided with closed facts only", async () => {
  const keyHash = await defaultKeyHasher(PRESENTED_KEY);
  const fake = createFakeDb(async () => []);
  const outcome = await verifyApiKeyOutcome({
    configId: DESKTOP_REGISTRY_KEY_CONFIG,
    key: PRESENTED_KEY,
    verifyApiKey: () =>
      mock(
        async () =>
          await Promise.reject(
            new Error(
              `connection lost for Bearer ${PRESENTED_KEY} hash=${keyHash} start=${PRESENTED_START}`,
            ),
          ),
      ),
    db: fake.db,
    now: () => NOW_MS,
  });
  expect(outcome.status).toBe("undecided");
  if (outcome.status === "undecided") {
    expect(outcome.cause).toMatchObject({
      _tag: "ApiKeyVerificationError",
      step: "verify",
      errorClass: "Error",
      message: "API key verify failed (Error)",
    });
    expect(outcome.cause.cause).toBeUndefined();
    const serialized = JSON.stringify(
      outcome.cause,
      Object.getOwnPropertyNames(outcome.cause),
    );
    expect(serialized).not.toContain(PRESENTED_KEY);
    expect(serialized).not.toContain(keyHash);
    expect(serialized).not.toContain(PRESENTED_START);
  }
  expect(fake.calls).toBe(0);
});

test("confirms INVALID_API_KEY via db select", async () => {
  const fake = createFakeDb(async () => []);
  const outcome = await verifyApiKeyOutcome({
    configId: DESKTOP_REGISTRY_KEY_CONFIG,
    key: PRESENTED_KEY,
    verifyApiKey: () =>
      mock(async () => ({
        valid: false,
        key: null,
        error: { code: "INVALID_API_KEY", message: "Invalid API key." },
      })),
    db: fake.db,
    now: () => NOW_MS,
  });
  expect(outcome).toEqual({
    status: "refused",
    reason: API_KEY_REFUSAL_REASON.invalid,
  });
  expect(fake.calls).toBe(1);
});

test.each([
  {
    label: "disabled row",
    row: { enabled: false, expiresAt: null },
    expectedStatus: "refused" as const,
    expectedReason: API_KEY_REFUSAL_REASON.disabled,
  },
  {
    label: "expired row",
    row: { enabled: true, expiresAt: new Date(NOW_MS) },
    expectedStatus: "refused" as const,
    expectedReason: API_KEY_REFUSAL_REASON.expired,
  },
  {
    label: "live row with no expiry",
    row: { enabled: true, expiresAt: null },
    expectedStatus: "undecided" as const,
    expectedReason: undefined,
  },
  {
    label: "live row with future expiry",
    row: { enabled: true, expiresAt: new Date(NOW_MS + 60_000) },
    expectedStatus: "undecided" as const,
    expectedReason: undefined,
  },
])(
  "INVALID_API_KEY confirmation for $label",
  async ({ row, expectedStatus, expectedReason }) => {
    const outcome = await verifyApiKeyOutcome({
      configId: DESKTOP_REGISTRY_KEY_CONFIG,
      key: PRESENTED_KEY,
      verifyApiKey: () =>
        mock(async () => ({
          valid: false,
          key: null,
          error: { code: "INVALID_API_KEY", message: "Invalid API key." },
        })),
      db: createFakeDb(async () => [row]).db,
      now: () => NOW_MS,
    });
    expect(outcome.status).toBe(expectedStatus);
    if (outcome.status === "refused" && expectedReason !== undefined) {
      expect(outcome.reason).toBe(expectedReason);
    }
    if (outcome.status === "undecided") {
      expect(outcome.cause).toMatchObject({
        _tag: "ApiKeyVerificationError",
        step: "confirm",
        code: "INVALID_API_KEY",
      });
    }
  },
);

test("INVALID_API_KEY confirmation DrizzleQueryError carries only closed facts and SQLSTATE", async () => {
  const keyHash = await defaultKeyHasher(PRESENTED_KEY);
  const pgCause = Object.assign(
    new Error(`timeout for ${keyHash} and ${PRESENTED_KEY}`),
    { code: "57014" },
  );
  const queryError = new DrizzleQueryError(
    "select enabled, expires_at from apikey where key = $1 and config_id = $2 limit 1",
    [keyHash, DESKTOP_REGISTRY_KEY_CONFIG],
    pgCause,
  );
  const outcome = await verifyApiKeyOutcome({
    configId: DESKTOP_REGISTRY_KEY_CONFIG,
    key: PRESENTED_KEY,
    verifyApiKey: () =>
      mock(async () => ({
        valid: false,
        key: null,
        error: { code: "INVALID_API_KEY", message: "Invalid API key." },
      })),
    db: createFakeDb(async () => await Promise.reject(queryError)).db,
    now: () => NOW_MS,
  });
  expect(outcome.status).toBe("undecided");
  if (outcome.status === "undecided") {
    expect(outcome.cause).toMatchObject({
      _tag: "ApiKeyVerificationError",
      step: "confirm",
      errorClass: "DrizzleQueryError",
      sqlState: "57014",
      message: "API key confirm failed (DrizzleQueryError, SQLSTATE 57014)",
    });
    expect(outcome.cause.cause).toBeUndefined();
    const inspected = JSON.stringify(
      outcome.cause,
      Object.getOwnPropertyNames(outcome.cause),
    );
    expect(inspected).not.toContain(keyHash);
    expect(inspected).not.toContain(PRESENTED_KEY);
    expect(inspected).not.toContain(PRESENTED_START);
  }
});

test("arbitrary thrown errors or unexpected answers carrying key or hash never leak into undecided causes", async () => {
  const keyHash = await defaultKeyHasher(PRESENTED_KEY);
  const arbitrarySpecArb = fc.record({
    step: fc.constantFrom(
      "verify" as const,
      "confirm" as const,
      "answer" as const,
    ),
    name: fc.oneof(
      fc.constantFrom("Error", "TypeError", "DrizzleQueryError", "CustomError"),
      fc.constant(PRESENTED_KEY),
      fc.constant(keyHash),
    ),
    messagePrefix: fc.string({ maxLength: 32 }),
    nestedMessage: fc.string({ maxLength: 32 }),
    extraValue: fc.string({ maxLength: 32 }),
    code: fc.oneof(
      fc.constant(undefined),
      fc.constantFrom("57014", "08006", "40001", "FAILED_TO_UPDATE_API_KEY"),
      fc.constant(PRESENTED_KEY),
      fc.constant(PRESENTED_START),
      fc.constant(keyHash),
    ),
  });

  const capturedSteps = new Set<"verify" | "confirm" | "answer">();
  await assertProperty(
    "arbitrary thrown errors or unexpected answers carrying key or hash never leak into undecided causes",
    fc.asyncProperty(arbitrarySpecArb, async (spec) => {
      const inner = Object.assign(
        new Error(
          `${spec.nestedMessage} ${PRESENTED_KEY} ${keyHash} ${PRESENTED_START}`,
        ),
        {
          detail: PRESENTED_KEY,
          params: [keyHash, PRESENTED_KEY],
          ...(spec.code === undefined ? {} : { code: spec.code }),
        },
      );
      const outer = Object.assign(
        new Error(
          `${spec.messagePrefix} Bearer ${PRESENTED_KEY} ${keyHash} ${PRESENTED_START}`,
          { cause: inner },
        ),
        {
          name: spec.name,
          extra: `${spec.extraValue}:${PRESENTED_KEY}:${keyHash}`,
          headers: { authorization: `Bearer ${PRESENTED_KEY}` },
        },
      );

      const runStep = async () => {
        switch (spec.step) {
          case "verify":
            return await verifyApiKeyOutcome({
              configId: DESKTOP_REGISTRY_KEY_CONFIG,
              key: PRESENTED_KEY,
              verifyApiKey: () => mock(async () => await Promise.reject(outer)),
              db: createFakeDb(async () => []).db,
              now: () => NOW_MS,
            });
          case "confirm":
            return await verifyApiKeyOutcome({
              configId: DESKTOP_REGISTRY_KEY_CONFIG,
              key: PRESENTED_KEY,
              verifyApiKey: () =>
                mock(async () => ({
                  valid: false,
                  key: null,
                  error: {
                    code: "INVALID_API_KEY",
                    message: "Invalid API key.",
                  },
                })),
              db: createFakeDb(async () => await Promise.reject(outer)).db,
              now: () => NOW_MS,
            });
          case "answer":
            return await verifyApiKeyOutcome({
              configId: DESKTOP_REGISTRY_KEY_CONFIG,
              key: PRESENTED_KEY,
              verifyApiKey: () =>
                mock(async () => ({
                  valid: false,
                  key: null,
                  error:
                    spec.code === undefined
                      ? null
                      : {
                          code: spec.code,
                          message: `${spec.messagePrefix} ${PRESENTED_KEY} ${keyHash}`,
                        },
                })),
              db: createFakeDb(async () => []).db,
              now: () => NOW_MS,
            });
          default: {
            spec.step satisfies never;
            return panic("Unhandled verification step");
          }
        }
      };
      const outcome = await runStep();

      expect(outcome.status).toBe("undecided");
      if (outcome.status === "undecided") {
        expect(outcome.cause.step).toBe(spec.step);
        expect(outcome.cause.cause).toBeUndefined();
        const serialized = JSON.stringify(
          outcome.cause,
          Object.getOwnPropertyNames(outcome.cause),
        );
        expect(serialized).not.toContain(PRESENTED_KEY);
        expect(serialized).not.toContain(keyHash);
        expect(serialized).not.toContain(PRESENTED_START);

        if (!capturedSteps.has(spec.step)) {
          capturedSteps.add(spec.step);
          const captured: unknown[] = [];
          setAnalyticsForTesting({
            capture: (event) => {
              captured.push(event);
            },
            identifyOrganizationGroup: () => undefined,
            flush: async () => undefined,
          });
          resetCaptureWindows();
          captureError(
            new HandlerError({
              status: 503,
              code: "internal_error",
              message: "Registry authorization is unavailable",
              cause: outcome.cause,
            }),
            {
              scope: {
                type: "handler",
                handlerId: "desktop.registry.request",
              },
              fingerprintKey: "desktop.auth.key_verification_undecided",
            },
          );
          expect(captured.length).toBe(1);
          const storedRecord = JSON.stringify(captured);
          expect(storedRecord).not.toContain(PRESENTED_KEY);
          expect(storedRecord).not.toContain(keyHash);
          expect(storedRecord).not.toContain(PRESENTED_START);
        }
      }
    }),
  );
  expect([...capturedSteps].toSorted()).toEqual([
    "answer",
    "confirm",
    "verify",
  ]);
});
