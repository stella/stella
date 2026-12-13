import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import {
  APP_LOCK_GRACE_MS,
  clearDevicePrivacyPreferences,
  DEFAULT_DEVICE_PRIVACY_PREFERENCES,
  effectivePrivacyBlur,
  readDevicePrivacyPreferences,
  shouldLockOnResume,
  writeDevicePrivacyPreferences,
} from "@/state/device-privacy";
import type { AccountStore } from "@/state/recent-searches";

const memoryStore = (): AccountStore => {
  const entries = new Map<string, string>();
  return {
    read: async (key) => entries.get(key) ?? null,
    remove: async (key) => {
      entries.delete(key);
    },
    write: async (key, value) => {
      entries.set(key, value);
    },
  };
};

const ACCOUNT = { serverUrl: "https://app.stll.app", userId: "user-1" };

describe("device privacy preferences", () => {
  test("defaults to both controls off when nothing is stored", async () => {
    const store = memoryStore();
    const outcome = await readDevicePrivacyPreferences(store, ACCOUNT);
    expect(Result.isOk(outcome)).toBe(true);
    if (Result.isOk(outcome)) {
      expect(outcome.value).toEqual(DEFAULT_DEVICE_PRIVACY_PREFERENCES);
    }
  });

  test("round-trips and clears per-account preferences", async () => {
    const store = memoryStore();
    await writeDevicePrivacyPreferences(store, ACCOUNT, {
      appLock: true,
      privacyBlur: false,
    });
    const first = await readDevicePrivacyPreferences(store, ACCOUNT);
    expect(Result.isOk(first) && first.value).toEqual({
      appLock: true,
      privacyBlur: false,
    });
    const other = await readDevicePrivacyPreferences(store, {
      ...ACCOUNT,
      userId: "user-2",
    });
    expect(Result.isOk(other) && other.value).toEqual(
      DEFAULT_DEVICE_PRIVACY_PREFERENCES,
    );
    await clearDevicePrivacyPreferences(store, ACCOUNT);
    const cleared = await readDevicePrivacyPreferences(store, ACCOUNT);
    expect(Result.isOk(cleared) && cleared.value).toEqual(
      DEFAULT_DEVICE_PRIVACY_PREFERENCES,
    );
  });

  test("returns Result.err when storage read fails rather than defaulting to off", async () => {
    const failingStore: AccountStore = {
      read: async () => await Promise.reject(new Error("keychain locked")),
      remove: async () => undefined,
      write: async () => undefined,
    };
    const outcome = await readDevicePrivacyPreferences(failingStore, ACCOUNT);
    expect(Result.isError(outcome)).toBe(true);
  });

  test("enables App Switcher blur whenever app lock or privacy blur is on", () => {
    expect(effectivePrivacyBlur({ appLock: false, privacyBlur: false })).toBe(
      false,
    );
    expect(effectivePrivacyBlur({ appLock: false, privacyBlur: true })).toBe(
      true,
    );
    expect(effectivePrivacyBlur({ appLock: true, privacyBlur: false })).toBe(
      true,
    );
  });

  test("locks on resume only after the grace window when app lock is enabled", () => {
    expect(
      shouldLockOnResume({
        appLock: false,
        backgroundedAtMs: 0,
        nowMs: APP_LOCK_GRACE_MS + 1000,
      }),
    ).toBe(false);
    expect(
      shouldLockOnResume({
        appLock: true,
        backgroundedAtMs: null,
        nowMs: 10_000,
      }),
    ).toBe(false);
    expect(
      shouldLockOnResume({
        appLock: true,
        backgroundedAtMs: 10_000,
        nowMs: 10_000 + APP_LOCK_GRACE_MS - 1,
      }),
    ).toBe(false);
    expect(
      shouldLockOnResume({
        appLock: true,
        backgroundedAtMs: 10_000,
        nowMs: 10_000 + APP_LOCK_GRACE_MS,
      }),
    ).toBe(true);
  });
});
