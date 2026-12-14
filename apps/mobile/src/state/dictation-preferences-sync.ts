import {
  DICTATION_PREFERENCES_PATH,
  dictationPreferencesSchema,
  type SyncedDictationPreferences,
} from "@stll/api-contract/dictation-preferences";

import { epochMilliseconds } from "@/connection/clock";
import type { Fetch } from "@/connection/http";
import type { AccessTokenSource } from "@/connection/session";
import { requestApi } from "@/state/api-request";
import {
  type DictationPreferences,
  readDictationPreferences,
  writeDictationPreferences,
} from "@/state/dictation-preferences";
import type { AccountStore } from "@/state/recent-searches";

const SYNC_TIMEOUT_MS = 10_000;

type AccountKeys = { readonly serverUrl: string; readonly userId: string };

/** Projects local preferences into the portable synced wire payload. */
export const toSyncedDictationPreferences = (
  preferences: DictationPreferences,
  updatedAt: number,
): SyncedDictationPreferences => ({
  modelId: preferences.modelId,
  cleanup: preferences.cleanup,
  style: preferences.style,
  translateTo: preferences.translateTo,
  citations: preferences.citations,
  cleanupInstructions: null,
  cleanupModel: null,
  updatedAt,
});

/**
 * Merges portable synced preferences into local preferences while preserving
 * device-local choices (enabled toggle, microphone routing, and cached modelClass
 * when modelId did not change).
 */
export const mergeSyncedDictationPreferences = (
  local: DictationPreferences,
  remote: SyncedDictationPreferences,
): DictationPreferences => ({
  ...local,
  modelId: remote.modelId,
  modelClass: remote.modelId === local.modelId ? local.modelClass : null,
  cleanup: remote.cleanup,
  style: remote.style,
  translateTo: remote.translateTo,
  citations: remote.citations,
});

/**
 * Pulls synced dictation preferences from the server and merges them into the
 * local account store when the server holds a saved copy (`updatedAt > 0`).
 * Never throws: offline or older servers leave local preferences intact.
 */
export const pullDictationPreferences = async ({
  account,
  fetch,
  source,
  store,
}: {
  readonly account: AccountKeys;
  readonly fetch: Fetch;
  readonly source: AccessTokenSource;
  readonly store: AccountStore;
}): Promise<DictationPreferences> => {
  const local = await readDictationPreferences(store, account);
  const response = await requestApi({
    fetch,
    source,
    path: DICTATION_PREFERENCES_PATH,
    schema: dictationPreferencesSchema,
    timeoutMs: SYNC_TIMEOUT_MS,
  });
  if (response.isErr() || response.value.updatedAt === 0) {
    return local;
  }
  const merged = mergeSyncedDictationPreferences(local, response.value);
  await writeDictationPreferences(store, account, merged);
  return merged;
};

/**
 * Pushes updated local preferences to the server so desktop and other mobile
 * devices adopt the same portable choices. Returns the server's winning copy
 * merged with local device-only fields, or `local` if the server cannot be
 * reached.
 */
export const pushDictationPreferences = async ({
  account,
  fetch,
  local,
  now = epochMilliseconds,
  source,
  store,
}: {
  readonly account: AccountKeys;
  readonly fetch: Fetch;
  readonly local: DictationPreferences;
  readonly now?: () => number;
  readonly source: AccessTokenSource;
  readonly store: AccountStore;
}): Promise<DictationPreferences> => {
  const payload = toSyncedDictationPreferences(local, Math.max(1, now()));
  const response = await requestApi({
    fetch,
    source,
    method: "PUT",
    path: DICTATION_PREFERENCES_PATH,
    body: payload,
    schema: dictationPreferencesSchema,
    timeoutMs: SYNC_TIMEOUT_MS,
  });
  if (response.isErr()) {
    return local;
  }
  const merged = mergeSyncedDictationPreferences(local, response.value);
  await writeDictationPreferences(store, account, merged);
  return merged;
};
