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
    expect(merged.modelId).toBe("model-b");
    expect(merged.modelClass).toBeNull();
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
      expect(String(input)).toEndWith(DICTATION_PREFERENCES_PATH);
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

    const result = await pullDictationPreferences({
      account: ACCOUNT,
      fetch,
      source: sourceFor(fetch),
      store,
    });

    expect(result.microphone).toBe("system");
    expect(result.modelId).toBe("elevenlabs/scribe-v3");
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
});
