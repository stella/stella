import { describe, expect, test } from "bun:test";

import { DICTATION_PREFERENCES_PATH } from "@stll/api-contract/dictation-preferences";

import type { Fetch } from "@/connection/http";
import {
  createAccessTokenSource,
  createSessionStore,
  type StoredSession,
} from "@/connection/session";
import {
  DEFAULT_DICTATION_PREFERENCES,
  readDictationPreferences,
  writeDictationPreferences,
} from "@/state/dictation-preferences";
import type { AccountStore } from "@/state/recent-searches";

import {
  mergeSyncedDictationPreferences,
  pullDictationPreferences,
  pushDictationPreferences,
} from "./dictation-preferences-sync";

const ACCOUNT = {
  serverUrl: "https://stella.example.com",
  userId: "user-1",
};

const memoryStore = (): AccountStore => {
  const items = new Map<string, string>();
  return {
    read: async (key) => items.get(key) ?? null,
    write: async (key, value) => {
      items.set(key, value);
    },
    remove: async (key) => {
      items.delete(key);
    },
  };
};

const SESSION: StoredSession = {
  serverUrl: ACCOUNT.serverUrl,
  issuer: `${ACCOUNT.serverUrl}/api/auth`,
  clientId: `${ACCOUNT.serverUrl}/v1/mcp/oauth/mobile-client-metadata.json`,
  tokenEndpoint: `${ACCOUNT.serverUrl}/api/auth/oauth2/token`,
  resource: `${ACCOUNT.serverUrl}/v1`,
  signInId: "sign-in-1",
  refreshToken: "refresh-1",
  userId: ACCOUNT.userId,
};

const sourceFor = (fetch: Fetch) => {
  const store = createSessionStore({
    read: async () => SESSION,
    write: async () => {},
    prepareClear: async () => {},
    clear: async () => {},
  });
  return createAccessTokenSource({
    fetch,
    initialAccess: {
      token: "access-token",
      expiresAt: Number.MAX_SAFE_INTEGER,
    },
    now: () => 0,
    session: SESSION,
    generation: store.generation(),
    store,
  });
};

describe("dictation preferences sync", () => {
  test("mergeSyncedDictationPreferences preserves device-local fields", () => {
    const local = {
      ...DEFAULT_DICTATION_PREFERENCES,
      enabled: false,
      microphone: "system" as const,
      modelId: "model-a",
      modelClass: {
        provider: "openai",
        outsideRegion: false,
        retainsData: false,
      },
    };
    const merged = mergeSyncedDictationPreferences(local, {
      modelId: "model-b",
      cleanup: true,
      style: "notes",
      translateTo: "en",
      citations: "as-dictated",
      cleanupInstructions: null,
      cleanupModel: null,
      updatedAt: 1000,
    });
    expect(merged.enabled).toBe(false);
    expect(merged.microphone).toBe("system");
    expect(merged.modelId).toBe("model-a");
    expect(merged.modelClass).toEqual(local.modelClass);
    expect(merged.cleanup).toBe(true);
    expect(merged.style).toBe("notes");
    expect(merged.translateTo).toBe("en");
    expect(merged.citations).toBe("as-dictated");
  });

  test("pullDictationPreferences merges remote updates and persists them", async () => {
    const store = memoryStore();
    await writeDictationPreferences(store, ACCOUNT, {
      ...DEFAULT_DICTATION_PREFERENCES,
      microphone: "system",
    });

    const fetch: Fetch = async (input) => {
      expect(input).toEndWith(DICTATION_PREFERENCES_PATH);
      return Response.json({
        modelId: "elevenlabs/scribe-v3",
        cleanup: true,
        style: "casual",
        translateTo: "de",
        citations: "as-dictated",
        cleanupInstructions: null,
        cleanupModel: null,
        updatedAt: 1_800_000_000_000,
      });
    };

    const result = (
      await pullDictationPreferences({
        account: ACCOUNT,
        fetch,
        source: sourceFor(fetch),
        store,
      })
    ).unwrap();

    expect(result.microphone).toBe("system");
    expect(result.modelId).toBeNull();
    expect(result.cleanup).toBe(true);
    expect(result.style).toBe("casual");
    expect(result.translateTo).toBe("de");
    expect(await readDictationPreferences(store, ACCOUNT)).toEqual(result);
  });

  test("pushDictationPreferences sends PUT and keeps local copy on failure", async () => {
    const store = memoryStore();
    const local = {
      ...DEFAULT_DICTATION_PREFERENCES,
      cleanup: true,
      style: "notes" as const,
    };
    const methods: string[] = [];
    const fetch: Fetch = async (_input, init) => {
      methods.push(init?.method ?? "GET");
      return new Response("Unavailable", { status: 503 });
    };

    const result = await pushDictationPreferences({
      account: ACCOUNT,
      fetch,
      local,
      now: () => 1_800_000_000_000,
      source: sourceFor(fetch),
      store,
    });

    expect(methods).toEqual(["PUT"]);
    expect(result).toEqual(local);
  });

  test("pending offline push uploads on next pull instead of being clobbered by older remote copy", async () => {
    const store = memoryStore();
    const offlineLocal = {
      ...DEFAULT_DICTATION_PREFERENCES,
      cleanup: true,
      style: "notes" as const,
    };
    await writeDictationPreferences(store, ACCOUNT, offlineLocal);

    // Offline push fails and marks pendingPush with timestamp 2000.
    const failingFetch: Fetch = async () =>
      new Response("Offline", { status: 503 });
    await pushDictationPreferences({
      account: ACCOUNT,
      fetch: failingFetch,
      local: offlineLocal,
      now: () => 2000,
      source: sourceFor(failingFetch),
      store,
    });

    // Next pull sees pendingPush and sends PUT with the offline change rather than GET.
    const sent: { method: string; body: unknown }[] = [];
    const onlineFetch: Fetch = async (_input, init) => {
      const parsed: unknown =
        typeof init?.body === "string" ? JSON.parse(init.body) : null;
      sent.push({ method: init?.method ?? "GET", body: parsed });
      return Response.json(parsed);
    };
    const synced = (
      await pullDictationPreferences({
        account: ACCOUNT,
        fetch: onlineFetch,
        source: sourceFor(onlineFetch),
        store,
      })
    ).unwrap();

    expect(sent).toHaveLength(1);
    expect(sent[0]?.method).toBe("PUT");
    expect(synced.style).toBe("notes");
    expect(synced.cleanup).toBe(true);
  });

  test("mobile edits retain synced cleanupInstructions and cleanupModel from remote", async () => {
    const store = memoryStore();
    const pullFetch: Fetch = async () =>
      Response.json({
        modelId: null,
        cleanup: true,
        style: "polished",
        translateTo: null,
        citations: "written",
        cleanupInstructions: "Use British spelling.",
        cleanupModel: "anthropic::claude-haiku-4-5",
        updatedAt: 1000,
      });

    const pulled = (
      await pullDictationPreferences({
        account: ACCOUNT,
        fetch: pullFetch,
        source: sourceFor(pullFetch),
        store,
      })
    ).unwrap();

    let pushedBody: unknown = null;
    const pushFetch: Fetch = async (_input, init) => {
      pushedBody =
        typeof init?.body === "string" ? JSON.parse(init.body) : null;
      return Response.json(pushedBody);
    };
    await pushDictationPreferences({
      account: ACCOUNT,
      fetch: pushFetch,
      local: { ...pulled, style: "casual" },
      now: () => 2000,
      source: sourceFor(pushFetch),
      store,
    });

    expect(pushedBody).toMatchObject({
      style: "casual",
      cleanupInstructions: "Use British spelling.",
      cleanupModel: "anthropic::claude-haiku-4-5",
    });
  });
});
