import { describe, expect, test } from "bun:test";

import { ORGANIZATION_AI_PROVIDERS } from "@stll/ai-catalog";

import { keyToStore } from "./ai-config-key";

const ADDRESS = "https://models.example.com/v1";
const STORED_KEY = { apiKey: "stored-key", apiKeyId: "stored-key-id" };

describe.each([...ORGANIZATION_AI_PROVIDERS])("a stored %s key", (provider) => {
  const scope = { provider, address: ADDRESS, region: "eu" } as const;
  const stored = { ...STORED_KEY, scope };

  test("is kept with its id for what it was entered for", () => {
    for (const entered of [undefined, "  "]) {
      expect(keyToStore({ entered, scope, stored })).toEqual({
        type: "key",
        key: STORED_KEY,
      });
    }
  });

  test.each([
    { address: "https://elsewhere.example.com/v1" },
    { region: "global" },
    { region: "ch" },
  ] as const)("is not kept for %j", (moved) => {
    const target = { ...scope, ...moved };
    expect(keyToStore({ entered: undefined, scope: target, stored })).toEqual({
      type: "entry-required",
    });
    expect(
      keyToStore({ entered: " new-key ", scope: target, stored }),
    ).toMatchObject({ type: "key", key: { apiKey: "new-key" } });
    expect(keyToStore({ entered: null, scope: target, stored })).toEqual({
      type: "key",
      key: null,
    });
  });

  test("is not kept once its stored address is no longer accepted", () => {
    expect(
      keyToStore({
        entered: undefined,
        scope,
        stored: { ...STORED_KEY, scope: { ...scope, address: null } },
      }),
    ).toEqual({ type: "entry-required" });
  });

  test("counts as none for another provider, and none asks for no key", () => {
    const none = { type: "key", key: null } as const;
    const other = ORGANIZATION_AI_PROVIDERS.find((id) => id !== provider);
    expect(other).toBeDefined();
    if (other !== undefined) {
      expect(
        keyToStore({
          entered: undefined,
          scope: { ...scope, provider: other },
          stored,
        }),
      ).toEqual(none);
    }
    expect(
      keyToStore({
        entered: undefined,
        scope: { ...scope, region: "global" },
        stored: { scope },
      }),
    ).toEqual(none);
  });
});
