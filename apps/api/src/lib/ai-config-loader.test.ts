import { Result } from "better-result";
import { beforeEach, describe, expect, mock, spyOn, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import { withoutContentEncryptionKeyForTesting } from "@/api/env-content-encryption";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import {
  decryptAIConfig,
  type OrgAIConfigReadFailure,
  unreadableOrgAIConfig,
} from "@/api/lib/ai-config-crypto";
import {
  createOrgAISettingsGetter,
  installDiscardedProviderErrorObserverForTest,
  loadOrgAIConfig,
  loadOrgAISettings,
  loadOrgSettingsForAuth,
  type OrgSettingsForAuth,
} from "@/api/lib/ai-config-loader";
import {
  decryptOrgAIConfigRow,
  ORG_AI_CONFIG_STATUS,
  resolvePromptCachingPreference,
} from "@/api/lib/ai-config-loader-core";
import * as aiConfigLoaderCore from "@/api/lib/ai-config-loader-core";
import * as captureModule from "@/api/lib/analytics/capture";
import { toSafeId } from "@/api/lib/branded-types";
import { DatabaseError } from "@/api/lib/errors/tagged-errors";
import {
  installRecordingAnalytics,
  installRecordingLogger,
} from "@/api/tests/helpers/recording-telemetry";
import {
  assertCanonicalStoredAIConfigError,
  assertClassifiedSettingsFailure,
  assertSettingsAnalyticsFrame,
  assertSettingsErrorLocations,
  assertSettingsFailureConfidential,
} from "@/api/tests/helpers/settings-failure-confidentiality";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

import { OWNERSHIP } from "../../../../scripts/ownership";

const decryptedAIConfig: OrgAIConfig = {
  providers: [
    {
      apiKey: "org-google-secret",
      provider: "google",
    },
  ],
  overrideModels: {
    chat: { provider: "google", modelId: "gemini-3.8-flash" },
    fast: { provider: "google", modelId: "gemini-3.8-flash" },
    pdf: { provider: "google", modelId: "gemini-3.8-flash" },
    reasoning: { provider: "google", modelId: "gemini-3.1-pro-preview" },
  },
  decision: null,
};

const decryptAIConfigMock = mock(async () => Result.ok(decryptedAIConfig));

beforeEach(() => {
  decryptAIConfigMock.mockClear();
});

const organizationId = toSafeId<"organization">("org_loader_test");
const userId = toSafeId<"user">("user_loader_test");

describe("createOrgAISettingsGetter", () => {
  test("loads lazily and reuses the result for sequential and concurrent consumers", async () => {
    const settings = {
      orgAIConfig: null,
      orgAIConfigStatus: ORG_AI_CONFIG_STATUS.ok,
      promptCachingEnabled: false,
      managedAIResidency: "eu",
      desktopAIActions: "preferred",
      lawSuggestions: "off",
    } satisfies OrgSettingsForAuth;
    const load = mock(async () => settings);
    const getSettings = createOrgAISettingsGetter(load);

    expect(load).not.toHaveBeenCalled();
    const [firstResult, concurrentResult] = await Promise.all([
      getSettings(),
      getSettings(),
    ]);
    expect(load).toHaveBeenCalledTimes(1);
    expect(firstResult).toBe(concurrentResult);
    expect(await getSettings()).toBe(firstResult);
    expect(load).toHaveBeenCalledTimes(1);
  });

  test("memoizes unreadable settings and rejected loads", async () => {
    const unreadable = {
      orgAIConfig: null,
      orgAIConfigStatus: ORG_AI_CONFIG_STATUS.unreadable,
      promptCachingEnabled: null,
      managedAIResidency: null,
      desktopAIActions: null,
      lawSuggestions: null,
    } as const;
    const loadUnreadable = mock(async () => unreadable);
    const getUnreadable = createOrgAISettingsGetter(loadUnreadable);
    expect(await getUnreadable()).toBe(unreadable);
    expect(await getUnreadable()).toBe(unreadable);
    expect(loadUnreadable).toHaveBeenCalledTimes(1);

    const failure = new DatabaseError({ message: "settings unavailable" });
    const loadRejected = mock(async () => await Promise.reject(failure));
    const getRejected = createOrgAISettingsGetter(loadRejected);
    const [firstError, secondError] = await Promise.all([
      rejectionOf(getRejected()),
      rejectionOf(getRejected()),
    ]);
    expect(firstError).toBe(failure);
    expect(secondError).toBe(failure);
    expect(await rejectionOf(getRejected())).toBe(failure);
    expect(loadRejected).toHaveBeenCalledTimes(1);
  });

  test("keeps independent callers isolated", async () => {
    const loadFirst = mock(async () => ({
      orgAIConfig: null,
      orgAIConfigStatus: ORG_AI_CONFIG_STATUS.ok,
      promptCachingEnabled: false,
      managedAIResidency: "eu" as const,
      desktopAIActions: "preferred" as const,
      lawSuggestions: "off" as const,
    }));
    const loadSecond = mock(async () => ({
      orgAIConfig: null,
      orgAIConfigStatus: ORG_AI_CONFIG_STATUS.ok,
      promptCachingEnabled: true,
      managedAIResidency: "us" as const,
      desktopAIActions: "preferred" as const,
      lawSuggestions: "off" as const,
    }));
    const getFirst = createOrgAISettingsGetter(loadFirst);
    const getSecond = createOrgAISettingsGetter(loadSecond);

    const [first, second] = await Promise.all([getFirst(), getSecond()]);
    expect(first.promptCachingEnabled).toBe(false);
    expect(second.promptCachingEnabled).toBe(true);
    expect(loadFirst).toHaveBeenCalledTimes(1);
    expect(loadSecond).toHaveBeenCalledTimes(1);
  });
});

type SettingsRow = {
  aiConfigEncrypted: Buffer | null;
  aiConfigIv: Buffer | null;
  promptCachingEnabled: boolean;
  managedAIResidency: "eu";
  desktopAIActions: "preferred";
};

const settingsReader = (row: SettingsRow) => {
  const db = {
    select: () => ({
      from: () => ({
        where: () => ({ limit: async () => [row] }),
      }),
    }),
    transaction: async <T>(run: (tx: unknown) => Promise<T>) => await run(db),
  };
  return asTestRaw<Parameters<typeof loadOrgAIConfig>[0]>(db);
};

describe("loadOrgAIConfig", () => {
  test("every runtime loader exposes only the shared confidentiality allowlist", async () => {
    const fixtures = {
      "incomplete-envelope": {
        aiConfigEncrypted: Buffer.from("stored-incomplete"),
        aiConfigIv: null,
      },
      "missing-key": {
        aiConfigEncrypted: Buffer.from("stored-missing-key"),
        aiConfigIv: Buffer.alloc(12, 21),
      },
      "decryption-failed": {
        aiConfigEncrypted: Buffer.from("stored-decryption"),
        aiConfigIv: Buffer.alloc(12, 22),
      },
      "invalid-json": {
        aiConfigEncrypted: Buffer.from('{"secret":'),
        aiConfigIv: Buffer.alloc(12),
      },
      "invalid-schema": {
        aiConfigEncrypted: Buffer.from(
          JSON.stringify({ providers: [{ apiKey: "stored-secret" }] }),
        ),
        aiConfigIv: Buffer.alloc(12),
      },
    } as const satisfies Record<
      OrgAIConfigReadFailure,
      { aiConfigEncrypted: Buffer; aiConfigIv: Buffer | null }
    >;
    const loaders = {
      loadOrgAIConfig,
      loadOrgAISettings,
      loadOrgSettingsForAuth,
    } as const;
    const isReason = (value: string): value is keyof typeof fixtures =>
      Object.hasOwn(fixtures, value);

    for (const reason of Object.keys(fixtures)) {
      if (!isReason(reason)) {
        continue;
      }
      const restoreKey =
        reason === "missing-key"
          ? withoutContentEncryptionKeyForTesting()
          : undefined;
      try {
        for (const [name, load] of Object.entries(loaders)) {
          const classified: unknown[] = [];
          const discarded: unknown[] = [];
          const restoreDiscardedObserver =
            installDiscardedProviderErrorObserverForTest((error) => {
              discarded.push(error);
            });
          const decryptRow = aiConfigLoaderCore.decryptOrgAIConfigRow;
          const decrypt = spyOn(
            aiConfigLoaderCore,
            "decryptOrgAIConfigRow",
          ).mockImplementation(
            async (...args: Parameters<typeof decryptRow>) => {
              const result = await decryptRow(...args);
              if (result.status === "corrupt") {
                classified.push(result.error);
              }
              return result;
            },
          );
          const analytics = installRecordingAnalytics();
          const logs = installRecordingLogger();
          const capture = spyOn(captureModule, "captureObservedError");
          const devErrors = spyOn(console, "error").mockImplementation(
            () => undefined,
          );
          try {
            const row = {
              ...fixtures[reason],
              promptCachingEnabled: false,
              managedAIResidency: "eu" as const,
              desktopAIActions: "preferred" as const,
            };
            const result = await load(settingsReader(row), {
              organizationId,
              userId,
            });
            let returned: unknown = result;
            if (name !== "loadOrgSettingsForAuth" && "error" in result) {
              returned = result.error;
            }
            assertSettingsFailureConfidential({
              reason,
              organizationId,
              outputs: {
                analyticsEvents: analytics.events,
                captureEntries: capture.mock.calls,
                developmentEntries: devErrors.mock.calls,
                groupIdentifies: analytics.groupIdentifies,
                logRecords: logs.records,
                returned,
              },
            });
            expect(classified).toHaveLength(1);
            assertClassifiedSettingsFailure(classified.at(0), reason);
            if (name === "loadOrgSettingsForAuth") {
              expect(discarded).toHaveLength(1);
              assertCanonicalStoredAIConfigError(discarded.at(0));
            } else {
              expect(discarded).toEqual([]);
            }
          } finally {
            restoreDiscardedObserver();
            decrypt.mockRestore();
            devErrors.mockRestore();
            capture.mockRestore();
            logs.restore();
            analytics.restore();
          }
        }
      } finally {
        restoreKey?.();
      }
    }
  });

  test("returns ok/null for nullish encrypted settings", async () => {
    const result = await decryptOrgAIConfigRow({
      decrypt: decryptAIConfigMock,
      organizationId,
      row: { aiConfigEncrypted: null, aiConfigIv: undefined },
    });

    expect(result).toEqual({ status: "ok", config: null });
    expect(decryptAIConfigMock).not.toHaveBeenCalled();
  });

  test("decodes bytea text before decrypting", async () => {
    const result = await decryptOrgAIConfigRow({
      decrypt: decryptAIConfigMock,
      organizationId,
      row: { aiConfigEncrypted: "\\x0a0b", aiConfigIv: "\\x0102" },
    });

    expect(result).toEqual({ status: "ok", config: decryptedAIConfig });
    expect(decryptAIConfigMock).toHaveBeenCalledWith(
      organizationId,
      Buffer.from([10, 11]),
      Buffer.from([1, 2]),
    );
  });

  test("treats a row with ciphertext but no IV (or vice versa) as corrupt", async () => {
    const missingIv = await decryptOrgAIConfigRow({
      decrypt: decryptAIConfig,
      organizationId,
      row: { aiConfigEncrypted: "\\x0a0b", aiConfigIv: null },
    });
    const missingCiphertext = await decryptOrgAIConfigRow({
      decrypt: decryptAIConfig,
      organizationId,
      row: { aiConfigEncrypted: null, aiConfigIv: "\\x0102" },
    });

    expect(missingIv.status).toBe("corrupt");
    expect(missingCiphertext.status).toBe("corrupt");
    if (
      missingIv.status !== "corrupt" ||
      missingCiphertext.status !== "corrupt"
    ) {
      throw new Error("Expected incomplete envelopes to be corrupt");
    }
    expect(missingIv.error.reason).toBe("incomplete-envelope");
    expect(missingCiphertext.error.reason).toBe("incomplete-envelope");
    expect(decryptAIConfigMock).not.toHaveBeenCalled();
  });

  test("preserves the classified result without throwing", async () => {
    const classified = unreadableOrgAIConfig(
      organizationId,
      "decryption-failed",
    );
    const decrypt = mock(async () => Result.err(classified));

    const result = await decryptOrgAIConfigRow({
      decrypt,
      organizationId,
      row: { aiConfigEncrypted: "\\x0a0b", aiConfigIv: "\\x0102" },
    });

    expect(result.status).toBe("corrupt");
    if (result.status !== "corrupt") {
      throw new Error("Expected decryption failure to be corrupt");
    }
    expect(result.error).toMatchObject({
      _tag: "OrgAIConfigReadError",
      message: "Decrypted organization AI configuration is unreadable",
      name: "OrgAIConfigReadError",
      reason: "decryption-failed",
    });
    expect(result.error).toBe(classified);
    expect(Object.hasOwn(result.error, "cause")).toBe(false);
    expect(Object.hasOwn(result.error, "metadata")).toBe(false);
  });

  test("emits only the allowlisted output for every classified failure", () => {
    const reasons = {
      "missing-key": true,
      "decryption-failed": true,
      "incomplete-envelope": true,
      "invalid-json": true,
      "invalid-schema": true,
    } as const satisfies Record<OrgAIConfigReadFailure, true>;
    const isReason = (value: string): value is keyof typeof reasons =>
      Object.hasOwn(reasons, value);

    for (const reason of Object.keys(reasons)) {
      if (!isReason(reason)) {
        continue;
      }
      const classifiedReason: OrgAIConfigReadFailure = reason;
      const logger = installRecordingLogger();
      const analytics = installRecordingAnalytics();
      const capture = spyOn(captureModule, "captureObservedError");
      const devErrors = spyOn(console, "error").mockImplementation(
        () => undefined,
      );
      try {
        const error = unreadableOrgAIConfig(organizationId, classifiedReason);
        assertSettingsFailureConfidential({
          reason: classifiedReason,
          organizationId,
          outputs: {
            analyticsEvents: analytics.events,
            captureEntries: capture.mock.calls,
            developmentEntries: devErrors.mock.calls,
            groupIdentifies: analytics.groupIdentifies,
            logRecords: logger.records,
            returned: error,
          },
        });
      } finally {
        devErrors.mockRestore();
        capture.mockRestore();
        analytics.restore();
        logger.restore();
      }
    }
  });

  test("the confidentiality suite exercises every allowlisted settings reader", () => {
    const boundary = OWNERSHIP.find(({ id }) => id === "ai-config-decrypt");
    if (boundary?.enforcement.kind !== "import") {
      throw new TypeError("AI config decryption must be import-confined");
    }
    const readers = boundary.enforcement.allowed
      .map(({ path }) => path)
      .filter((path) => !path.includes(".test.") && !path.includes("/tests/"));

    expect(readers.toSorted()).toEqual(
      [
        "apps/api/src/lib/ai-config-loader.ts",
        "apps/api/src/lib/ai-config-loader-core.ts",
        "apps/api/src/handlers/organization-settings/read-ai-config.ts",
        "apps/api/src/handlers/organization-settings/update-ai-config.ts",
      ].toSorted(),
    );
  });

  test("rejects an analytics frame from another repository source", () => {
    expect(() =>
      assertSettingsAnalyticsFrame("apps/api/src/lib/ai-config.ts:12:3"),
    ).toThrow("apps/api/src/lib/ai-config-response.ts:[line]:[column]");
  });

  test.each([
    {
      name: "an extra valid content-derived frame",
      mutate: (stack: string) =>
        `${stack}\n    at stored (${import.meta.dir}/ai-config-loader.ts:1:1)`,
    },
    {
      name: "a content-derived function token in a valid frame",
      mutate: (stack: string) => stack.replace("at trusted", "at stored"),
    },
    {
      name: "a valid frame in another source file",
      mutate: (stack: string) =>
        stack.replace("ai-config-loader.ts", "ai-config.ts"),
    },
  ])("rejects $name", ({ mutate }) => {
    const sourceURL = `${import.meta.dir}/ai-config-loader.ts`;
    const trusted = new Error("canonical");
    const hostile = new Error("canonical");
    trusted.stack = `Error: canonical\n    at trusted (${sourceURL}:10:20)`;
    hostile.stack = mutate(trusted.stack);
    Object.defineProperty(trusted, "sourceURL", { value: sourceURL });
    Object.defineProperty(hostile, "sourceURL", { value: sourceURL });

    expect(() => assertSettingsErrorLocations(hostile, trusted)).toThrow(
      "expect(received).toBe(expected)",
    );
  });
});

describe("resolvePromptCachingPreference", () => {
  test("defaults to enabled when settings are absent", async () => {
    expect(resolvePromptCachingPreference(undefined)).toBe(true);
  });

  test("returns the stored preference", async () => {
    expect(
      resolvePromptCachingPreference({ promptCachingEnabled: false }),
    ).toBe(false);
  });
});
