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
    expect(await readDevicePrivacyPreferences(store, ACCOUNT)).toEqual(
      DEFAULT_DEVICE_PRIVACY_PREFERENCES,
    );
  });

  test("round-trips and clears per-account preferences", async () => {
    const store = memoryStore();
    await writeDevicePrivacyPreferences(store, ACCOUNT, {
      appLock: true,
      privacyBlur: false,
    });
    expect(await readDevicePrivacyPreferences(store, ACCOUNT)).toEqual({
      appLock: true,
      privacyBlur: false,
    });
    expect(
      await readDevicePrivacyPreferences(store, {
        ...ACCOUNT,
        userId: "user-2",
      }),
    ).toEqual(DEFAULT_DEVICE_PRIVACY_PREFERENCES);
    await clearDevicePrivacyPreferences(store, ACCOUNT);
    expect(await readDevicePrivacyPreferences(store, ACCOUNT)).toEqual(
      DEFAULT_DEVICE_PRIVACY_PREFERENCES,
    );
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
