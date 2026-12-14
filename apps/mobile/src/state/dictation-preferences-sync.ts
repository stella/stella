import { Result } from "better-result";
import * as v from "valibot";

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
  type DictationPreferencesUnreadableError,
  readDictationChoice,
  writeDictationPreferences,
} from "@/state/dictation-preferences";
import { type AccountStore, keyPart } from "@/state/recent-searches";

const SYNC_TIMEOUT_MS = 10_000;

type AccountKeys = { readonly serverUrl: string; readonly userId: string };

const syncMetaSchema = v.object({
  updatedAt: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  pendingPush: v.boolean(),
  modelId: v.optional(v.nullable(v.string()), null),
  cleanupInstructions: v.nullable(v.string()),
  cleanupModel: v.nullable(v.string()),
});

type SyncMeta = v.InferOutput<typeof syncMetaSchema>;

const EMPTY_META: SyncMeta = {
  updatedAt: 0,
  pendingPush: false,
  modelId: null,
  cleanupInstructions: null,
  cleanupModel: null,
};

const syncMetaKey = ({ serverUrl, userId }: AccountKeys): string =>
  `dictation-preferences-sync.${keyPart(serverUrl)}.${keyPart(userId)}`;

const readSyncMeta = async (
  store: AccountStore,
  account: AccountKeys,
): Promise<SyncMeta> => {
  const raw = await store.read(syncMetaKey(account)).catch(() => null);
  if (raw === null) {
    return EMPTY_META;
  }
  const parsed = v.safeParse(
    v.pipe(v.string(), v.parseJson(), syncMetaSchema),
    raw,
  );
  return parsed.success ? parsed.output : EMPTY_META;
};

const writeSyncMeta = async (
  store: AccountStore,
  account: AccountKeys,
  meta: SyncMeta,
): Promise<void> => {
  await store.write(syncMetaKey(account), JSON.stringify(meta));
};

/** Projects local preferences into the portable synced wire payload, retaining synced desktop-only fields. */
const toSyncedDictationPreferences = (
  preferences: DictationPreferences,
  updatedAt: number,
  retained: Pick<SyncMeta, "cleanupInstructions" | "cleanupModel"> = EMPTY_META,
): SyncedDictationPreferences => ({
  modelId: preferences.modelId,
  cleanup: preferences.cleanup,
  style: preferences.style,
  translateTo: preferences.translateTo,
  citations: preferences.citations,
  cleanupInstructions: retained.cleanupInstructions,
  cleanupModel: retained.cleanupModel,
  updatedAt,
});

/**
 * Merges portable synced preferences into local preferences while preserving
 * device-local choices (enabled toggle, microphone routing, and local model
 * selection with its per-device label acknowledgement).
 */
export const mergeSyncedDictationPreferences = (
  local: DictationPreferences,
  remote: SyncedDictationPreferences,
): DictationPreferences => ({
  ...local,
  cleanup: remote.cleanup,
  style: remote.style,
  translateTo: remote.translateTo,
  citations: remote.citations,
});

/**
 * Pushes updated local preferences to the server so desktop and other mobile
 * devices adopt the same portable choices. Preserves desktop-configured
 * `cleanupInstructions` and `cleanupModel` that mobile does not edit, and
 * records `pendingPush` if the upload fails so a later pull never overwrites
 * offline changes.
 */
export const pushDictationPreferences = async ({
  account,
  fetch,
  local,
  now = epochMilliseconds,
  source,
  store,
  timestampOverride,
}: {
  readonly account: AccountKeys;
  readonly fetch: Fetch;
  readonly local: DictationPreferences;
  readonly now?: () => number;
  readonly source: AccessTokenSource;
  readonly store: AccountStore;
  readonly timestampOverride?: number | undefined;
}): Promise<DictationPreferences> => {
  const meta = await readSyncMeta(store, account);
  const updatedAt = timestampOverride ?? Math.max(1, now(), meta.updatedAt + 1);
  const payload = toSyncedDictationPreferences(local, updatedAt, meta);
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
    await writeSyncMeta(store, account, {
      ...meta,
      updatedAt,
      pendingPush: true,
    }).catch(() => undefined);
    return local;
  }
  const merged = mergeSyncedDictationPreferences(local, response.value);
  await writeDictationPreferences(store, account, merged);
  await writeSyncMeta(store, account, {
    updatedAt: response.value.updatedAt,
    pendingPush: false,
    modelId: response.value.modelId,
    cleanupInstructions: response.value.cleanupInstructions,
    cleanupModel: response.value.cleanupModel,
  }).catch(() => undefined);
  return merged;
};

/**
 * Pulls synced dictation preferences from the server and merges them into the
 * local account store when the server holds a newer copy (`updatedAt > local`).
 * If an earlier local change failed to upload (`pendingPush`), pushes it first
 * so offline edits are never clobbered.
 */
export const pullDictationPreferences = async ({
  account,
  fetch,
  now = epochMilliseconds,
  source,
  store,
}: {
  readonly account: AccountKeys;
  readonly fetch: Fetch;
  readonly now?: () => number;
  readonly source: AccessTokenSource;
  readonly store: AccountStore;
}): Promise<
  Result<DictationPreferences, DictationPreferencesUnreadableError>
> => {
  const localChoice = await readDictationChoice(store, account);
  if (localChoice.isErr()) {
    return localChoice;
  }
  const local = localChoice.value;
  const meta = await readSyncMeta(store, account);
  if (meta.pendingPush) {
    return Result.ok(
      await pushDictationPreferences({
        account,
        fetch,
        local,
        now,
        source,
        store,
        timestampOverride: meta.updatedAt > 0 ? meta.updatedAt : undefined,
      }),
    );
  }
  const response = await requestApi({
    fetch,
    source,
    path: DICTATION_PREFERENCES_PATH,
    schema: dictationPreferencesSchema,
    timeoutMs: SYNC_TIMEOUT_MS,
  });
  if (
    response.isErr() ||
    response.value.updatedAt === 0 ||
    response.value.updatedAt <= meta.updatedAt
  ) {
    return Result.ok(local);
  }
  const merged = mergeSyncedDictationPreferences(local, response.value);
  await writeDictationPreferences(store, account, merged);
  await writeSyncMeta(store, account, {
    updatedAt: response.value.updatedAt,
    pendingPush: false,
    modelId: response.value.modelId,
    cleanupInstructions: response.value.cleanupInstructions,
    cleanupModel: response.value.cleanupModel,
  }).catch(() => undefined);
  return Result.ok(merged);
};
