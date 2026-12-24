import { describe, expect, test } from "bun:test";

import { memoryStorage } from "@/lib/memory-storage.test-fixtures";
import {
  createGrantStore,
  grantStorageKey,
  type StoredGrant,
} from "@/lib/oauth/grant-store";

const grant: StoredGrant = {
  clientId:
    "https://api.example.test/v1/mcp/oauth/outlook-client-metadata.json",
  issuer: "https://api.example.test/api/auth",
  refreshToken: "refresh-1",
  resource: "https://api.example.test/v1",
  revocationEndpoint: "https://api.example.test/api/auth/oauth2/revoke",
  tokenEndpoint: "https://api.example.test/api/auth/oauth2/token",
};

describe("grant store", () => {
  test("keeps the grant under the mailbox partition", () => {
    const storage = memoryStorage();
    const store = createGrantStore({ partitionKey: "mailbox-1", storage });

    store.write(grant);

    expect(store.read()).toEqual(grant);
    expect([...storage.values.keys()]).toEqual([grantStorageKey("mailbox-1")]);
    expect(
      createGrantStore({ partitionKey: undefined, storage }).read(),
    ).toBeNull();
  });

  test("forgets the grant", () => {
    const store = createGrantStore({
      partitionKey: undefined,
      storage: memoryStorage(),
    });
    store.write(grant);
    store.clear();

    expect(store.read()).toBeNull();
  });

  test("ignores a damaged or foreign value", () => {
    const storage = memoryStorage();
    const store = createGrantStore({ partitionKey: undefined, storage });

    storage.setItem(grantStorageKey(undefined), "{not json");
    expect(store.read()).toBeNull();

    storage.setItem(
      grantStorageKey(undefined),
      JSON.stringify({ ...grant, refreshToken: "" }),
    );
    expect(store.read()).toBeNull();
  });

  test("works without storage", () => {
    const store = createGrantStore({ partitionKey: undefined, storage: null });
    store.write(grant);

    expect(store.read()).toBeNull();
  });
});
