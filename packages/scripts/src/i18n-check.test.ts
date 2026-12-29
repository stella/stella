import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  acceptSourceChanges,
  buildCommonValueMap,
  emptyBaseline,
  findCommonDuplicates,
  findSharedValueDuplicates,
  findSourceChanges,
  findStaleBaselineEntries,
  findUntranslated,
  flattenMessages,
  isSorted,
  parseSourceLock,
  serializeSourceLock,
  sortKeys,
  syncMessages,
  syncSourceLock,
} from "./i18n-check";
import type { CheckBaseline, NestedMessages } from "./i18n-check";

describe("syncMessages", () => {
  test("adds missing top-level keys", () => {
    const source: NestedMessages = {
      greeting: "Hello",
      farewell: "Goodbye",
    };
    const target: NestedMessages = { greeting: "Ahoj" };

    const result = syncMessages(source, target);

    expect(result).toEqual({
      farewell: "Goodbye",
      greeting: "Ahoj",
    });
  });

  test("adds missing nested keys", () => {
    const source: NestedMessages = {
      auth: { login: "Log in", logout: "Log out" },
    };
    const target: NestedMessages = {};

    const result = syncMessages(source, target);

    expect(result).toEqual({
      auth: { login: "Log in", logout: "Log out" },
    });
  });

  test("removes extra top-level keys", () => {
    const source: NestedMessages = { greeting: "Hello" };
    const target: NestedMessages = {
      greeting: "Ahoj",
      obsolete: "Old value",
    };

    const result = syncMessages(source, target);

    expect(result).toEqual({ greeting: "Ahoj" });
  });

  test("removes extra nested keys and cleans empty parents", () => {
    const source: NestedMessages = { greeting: "Hello" };
    const target: NestedMessages = {
      greeting: "Ahoj",
      auth: { old: "Stará hodnota" },
    };

    const result = syncMessages(source, target);

    expect(result).toEqual({ greeting: "Ahoj" });
  });

  test("preserves existing translations", () => {
    const source: NestedMessages = {
      greeting: "Hello",
      auth: { login: "Log in" },
    };
    const target: NestedMessages = {
      greeting: "Ahoj",
      auth: { login: "Přihlásit se" },
    };

    const result = syncMessages(source, target);

    expect(result).toEqual({
      auth: { login: "Přihlásit se" },
      greeting: "Ahoj",
    });
  });

  test("handles additions and removals in one call", () => {
    const source: NestedMessages = {
      greeting: "Hello",
      auth: { login: "Log in" },
    };
    const target: NestedMessages = {
      greeting: "Ahoj",
      obsolete: "Starý",
      auth: { login: "Přihlásit se", old: "Staré" },
    };

    const result = syncMessages(source, target);

    expect(result).toEqual({
      auth: { login: "Přihlásit se" },
      greeting: "Ahoj",
    });
  });

  test("returns sorted object when already in sync", () => {
    const source: NestedMessages = {
      greeting: "Hello",
      auth: { login: "Log in" },
    };
    const target: NestedMessages = {
      greeting: "Ahoj",
      auth: { login: "Přihlásit se" },
    };

    const result = syncMessages(source, target);

    expect(result).toEqual({
      auth: { login: "Přihlásit se" },
      greeting: "Ahoj",
    });
    expect(Object.keys(result)).toEqual(["auth", "greeting"]);
  });

  test("does not mutate the original target", () => {
    const source: NestedMessages = { greeting: "Hello" };
    const target: NestedMessages = { obsolete: "Old" };
    const originalTarget = structuredClone(target);

    syncMessages(source, target);

    expect(target).toEqual(originalTarget);
  });
});

describe("sortKeys", () => {
  test("sorts top-level keys alphabetically", () => {
    const input: NestedMessages = {
      zebra: "Z",
      apple: "A",
      mango: "M",
    };

    const result = sortKeys(input);

    expect(Object.keys(result)).toEqual(["apple", "mango", "zebra"]);
  });

  test("sorts nested keys recursively", () => {
    const input: NestedMessages = {
      z: { beta: "B", alpha: "A" },
      a: "first",
    };

    const result = sortKeys(input);

    expect(Object.keys(result)).toEqual(["a", "z"]);
    const z = result["z"];
    expect(z).toBeDefined();
    expect(typeof z === "object" && Object.keys(z)).toEqual(["alpha", "beta"]);
  });

  test("preserves values while sorting", () => {
    const input: NestedMessages = {
      b: "two",
      a: "one",
    };

    const result = sortKeys(input);

    expect(result).toEqual({ a: "one", b: "two" });
  });
});

describe("isSorted", () => {
  test("returns true for sorted top-level keys", () => {
    expect(isSorted({ a: "1", b: "2", c: "3" })).toBe(true);
  });

  test("returns false for unsorted top-level keys", () => {
    expect(isSorted({ b: "2", a: "1" })).toBe(false);
  });

  test("returns true for sorted nested keys", () => {
    expect(isSorted({ a: { x: "1", y: "2" }, b: "3" })).toBe(true);
  });

  test("returns false for unsorted nested keys", () => {
    expect(isSorted({ a: { y: "2", x: "1" }, b: "3" })).toBe(false);
  });

  test("returns true for empty object", () => {
    expect(isSorted({})).toBe(true);
  });

  test("returns true for single key", () => {
    expect(isSorted({ only: "one" })).toBe(true);
  });
});

describe("findUntranslated", () => {
  const en: NestedMessages = {
    common: { greeting: "Hello", api: "API", count: "{n}", ok: "OK" },
    auth: { signIn: "Sign in" },
  };

  test("flags a key whose value equals the English source", () => {
    const target: NestedMessages = {
      common: { greeting: "Hello", api: "API", count: "{n}", ok: "OK" },
      auth: { signIn: "Přihlásit se" },
    };
    expect(findUntranslated(en, target, "cs", emptyBaseline())).toEqual([
      "common.greeting",
    ]);
  });

  test("skips trivially-identical values (brand tokens, placeholders, short)", () => {
    const target: NestedMessages = {
      common: { greeting: "Ahoj", api: "API", count: "{n}", ok: "OK" },
      auth: { signIn: "Přihlásit se" },
    };
    // "API", "{n}", "OK" are identical to en but must not be flagged.
    expect(findUntranslated(en, target, "cs", emptyBaseline())).toEqual([]);
  });

  test("skips keys grandfathered for that locale in the baseline", () => {
    const target: NestedMessages = {
      common: { greeting: "Hello", api: "API", count: "{n}", ok: "OK" },
      auth: { signIn: "Přihlásit se" },
    };
    const baseline: CheckBaseline = {
      ...emptyBaseline(),
      identicalToSource: { "common.greeting": ["cs"] },
    };
    expect(findUntranslated(en, target, "cs", baseline)).toEqual([]);
    // ...but still flagged for a locale NOT in the baseline list.
    expect(findUntranslated(en, target, "de", baseline)).toEqual([
      "common.greeting",
    ]);
  });
});

describe("findUntranslated — nested ICU braces (regression)", () => {
  // Real en.json value: a select whose "other" branch mixes literal text
  // ("New ") with a nested placeholder ({layout}). A brace-matcher that
  // closes on the FIRST "}" (instead of the matching one) swallows "New"
  // entirely, so a byte-identical locale copy is wrongly treated as
  // language-neutral and never flagged as untranslated.
  test("flags a verbatim copy of a nested select as untranslated", () => {
    const en: NestedMessages = {
      folio: { newView: "{layoutType, select, other {New {layout}}}" },
    };
    const target: NestedMessages = {
      folio: { newView: "{layoutType, select, other {New {layout}}}" },
    };
    expect(findUntranslated(en, target, "cs", emptyBaseline())).toEqual([
      "folio.newView",
    ]);
  });

  test("counts plural branch text but not the plural placeholder itself", () => {
    const en: NestedMessages = {
      docs: { count: "{count, plural, one {# document} other {# documents}}" },
    };
    const target: NestedMessages = {
      docs: { count: "{count, plural, one {# document} other {# documents}}" },
    };
    expect(findUntranslated(en, target, "cs", emptyBaseline())).toEqual([
      "docs.count",
    ]);
  });

  test("still strips a flat placeholder-only value", () => {
    const en: NestedMessages = { common: { count: "{n}" } };
    const target: NestedMessages = { common: { count: "{n}" } };
    expect(findUntranslated(en, target, "cs", emptyBaseline())).toEqual([]);
  });
});

describe("findCommonDuplicates", () => {
  const en: NestedMessages = {
    common: { remove: "Remove", save: "Save" },
    folio: { removeThing: "Remove", uniqueLabel: "Insert footnote" },
    chat: { saveDraft: "Save" },
  };

  test("flags feature keys that duplicate a common.* value and suggests reuse", () => {
    expect(findCommonDuplicates(en, emptyBaseline())).toEqual([
      { key: "chat.saveDraft", reuse: "common.save" },
      { key: "folio.removeThing", reuse: "common.remove" },
    ]);
  });

  test("does not flag common.* keys themselves or non-duplicate feature keys", () => {
    const result = findCommonDuplicates(en, emptyBaseline());
    expect(result.some((o) => o.key.startsWith("common."))).toBe(false);
    expect(result.some((o) => o.key === "folio.uniqueLabel")).toBe(false);
  });

  test("skips baseline-grandfathered duplicates", () => {
    const baseline: CheckBaseline = {
      ...emptyBaseline(),
      duplicatesCommon: ["folio.removeThing"],
    };
    expect(findCommonDuplicates(en, baseline)).toEqual([
      { key: "chat.saveDraft", reuse: "common.save" },
    ]);
  });
});

describe("findSharedValueDuplicates", () => {
  const en: NestedMessages = {
    common: { save: "Save" },
    billing: { week: "Week", saveAlias: "Save" },
    workspaces: {
      week: "Week",
      unique: "Timeline",
      calA: "Quarter",
      calB: "Quarter",
    },
    chat: { id: "OK" },
  };

  test("flags feature keys that share a value and lists the others", () => {
    expect(findSharedValueDuplicates(en, emptyBaseline())).toEqual([
      { key: "billing.week", shares: ["workspaces.week"] },
      { key: "workspaces.week", shares: ["billing.week"] },
    ]);
  });

  test("does not flag values already held by a common.* key", () => {
    // "Save" lives in common.save, so billing.saveAlias is a common-duplicate
    // (handled by findCommonDuplicates), not a shared-value finding.
    const keys = findSharedValueDuplicates(en, emptyBaseline()).map(
      (o) => o.key,
    );
    expect(keys).not.toContain("billing.saveAlias");
  });

  test("skips trivially-identical values and unique feature values", () => {
    const keys = findSharedValueDuplicates(en, emptyBaseline()).map(
      (o) => o.key,
    );
    expect(keys).not.toContain("chat.id"); // "OK" is trivially identical
    expect(keys).not.toContain("workspaces.unique");
  });

  test("does not flag values duplicated within a single namespace", () => {
    // "Quarter" is shared by workspaces.calA and workspaces.calB only; a value
    // repeated inside one feature is not a cross-namespace "hoist to common.*"
    // signal, so it must not be flagged.
    const keys = findSharedValueDuplicates(en, emptyBaseline()).map(
      (o) => o.key,
    );
    expect(keys).not.toContain("workspaces.calA");
    expect(keys).not.toContain("workspaces.calB");
  });

  test("skips baseline-grandfathered shared values", () => {
    const baseline: CheckBaseline = {
      ...emptyBaseline(),
      duplicateValues: ["billing.week"],
    };
    expect(findSharedValueDuplicates(en, baseline)).toEqual([
      { key: "workspaces.week", shares: ["billing.week"] },
    ]);
  });
});

describe("buildCommonValueMap", () => {
  test("maps each common value to its first common key, ignoring non-common", () => {
    const map = buildCommonValueMap({
      common: { a: "Remove", b: "Remove", c: "Save" },
      other: { d: "Remove" },
    });
    expect(map.get("Remove")).toBe("common.a"); // first wins
    expect(map.get("Save")).toBe("common.c");
    expect(map.size).toBe(2);
  });
});

describe("findStaleBaselineEntries", () => {
  const en: NestedMessages = {
    common: { save: "Save" },
    chat: { saveDraft: "Save", title: "Conversation" },
    tasks: { title: "Conversation", status: "Status" },
  };
  const locales = new Map<string, NestedMessages>([
    ["de", { chat: { title: "Unterhaltung" }, tasks: { status: "Status" } }],
  ]);

  test("keeps every entry the catalogs still need", () => {
    const baseline: CheckBaseline = {
      identicalToSource: { "tasks.status": ["de"] },
      duplicatesCommon: ["chat.saveDraft"],
      duplicateValues: ["chat.title", "tasks.title"],
      unusedKeys: [],
    };
    expect(findStaleBaselineEntries({ source: en, locales, baseline })).toEqual(
      [],
    );
  });

  test("reports resolved, removed, and unknown-locale entries", () => {
    const baseline: CheckBaseline = {
      identicalToSource: {
        "chat.title": ["de"],
        "tasks.gone": ["de"],
        "tasks.status": ["xx"],
      },
      duplicatesCommon: ["tasks.status"],
      duplicateValues: ["tasks.status"],
      unusedKeys: [],
    };
    expect(findStaleBaselineEntries({ source: en, locales, baseline })).toEqual(
      [
        "identicalToSource: chat.title (de)",
        "identicalToSource: tasks.gone (de)",
        "identicalToSource: tasks.status (xx)",
        "duplicatesCommon: tasks.status",
        "duplicateValues: tasks.status",
      ],
    );
  });
});

describe("source lock", () => {
  // Flat, dot-free keys: nesting is syncMessages' concern, not the lock's.
  const messages = fc.dictionary(
    fc.stringMatching(/^[a-z][a-zA-Z]{0,6}$/u),
    fc.string({ maxLength: 8 }),
  );

  test("sync never clears a changed source and is a fixed point", async () => {
    await assertProperty(
      "sync never clears a changed source and is a fixed point",
      fc.property(messages, messages, (source, locked) => {
        const lock = new Map(Object.entries(locked));
        const synced = syncSourceLock(source, lock);

        expect([...synced.keys()].toSorted()).toEqual(
          Object.keys(source).toSorted(),
        );
        for (const [key, value] of Object.entries(source)) {
          expect(synced.get(key)).toBe(lock.get(key) ?? value);
        }
        expect(
          findSourceChanges(source, synced)
            .map(({ key }) => key)
            .toSorted(),
        ).toEqual(
          Object.entries(source)
            .filter(([key, value]) => lock.has(key) && lock.get(key) !== value)
            .map(([key]) => key)
            .toSorted(),
        );
        expect(syncSourceLock(source, synced)).toEqual(synced);
      }),
    );
  });

  test("accepting a key clears its change and no other", () => {
    const source: NestedMessages = {
      nav: { knowledge: "Intelligence", matters: "Matters" },
    };
    const lock = new Map([
      ["nav.knowledge", "Knowledge"],
      ["nav.matters", "Cases"],
    ]);
    expect(findSourceChanges(source, lock)).toHaveLength(2);

    const accepted = acceptSourceChanges({
      source,
      lock,
      keys: ["nav.knowledge"],
    });

    expect(findSourceChanges(source, accepted)).toEqual([
      { key: "nav.matters", locked: "Cases", current: "Matters" },
    ]);
  });

  test("accepting a key the source does not have fails", () => {
    expect(() =>
      acceptSourceChanges({
        source: { nav: { matters: "Matters" } },
        lock: new Map([["nav.matters", "Matters"]]),
        keys: ["nav.missing"],
      }),
    ).toThrow("nav.missing is not in en.json");
  });

  test("a lock round-trips through its file and rejects other shapes", () => {
    const lock = new Map([
      ["a.b", "Line\nbreak “quoted” ä"],
      ["c", ""],
    ]);
    expect(parseSourceLock(serializeSourceLock(lock), "lock.json")).toEqual(
      lock,
    );
    expect(() => parseSourceLock('{"a":{"b":"x"}}', "lock.json")).toThrow(
      "lock.json is not a map of message keys to English values",
    );
  });
});

test("catalog sync preserves inputs and is a fixed point", async () => {
  const key = fc.stringMatching(/^[a-z]{1,6}$/u);
  const leaf = fc.string({ maxLength: 12 });
  const catalog = fc.dictionary(key, fc.oneof(leaf, fc.dictionary(key, leaf)));
  await assertProperty(
    "catalog sync preserves inputs and is a fixed point",
    fc.property(catalog, catalog, (source, target) => {
      const originalSource = structuredClone(source);
      const originalTarget = structuredClone(target);
      const result = syncMessages(source, target);
      expect(source).toEqual(originalSource);
      expect(target).toEqual(originalTarget);
      expect([...flattenMessages(result).keys()].toSorted()).toEqual(
        [...flattenMessages(source).keys()].toSorted(),
      );
      expect(syncMessages(source, result)).toEqual(result);
    }),
    { numRuns: 100 },
  );
});

test.each([
  {
    name: "leaf to namespace",
    source: { caption: "Caption" },
    target: "Old caption",
  },
  {
    name: "namespace to leaf",
    source: "Caption",
    target: { old: "Old caption" },
  },
])(
  "sync keeps replacement messages when changing $name",
  ({ source, target }) => {
    const english = { section: { value: source, sibling: "Keep" } };
    const translated = { section: { value: target, sibling: "Translation" } };
    const original = structuredClone(translated);
    const result = syncMessages(english, translated);
    expect(result).toEqual({
      section: { value: source, sibling: "Translation" },
    });
    expect(translated).toEqual(original);
    expect(syncMessages(english, result)).toEqual(result);
  },
);
