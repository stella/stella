import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  buildCourtMapFromEntries,
  isCourtCode,
  normalizeCourtQuery,
  resolveCourtCode,
} from "./courts.js";

test("court entries override extras and duplicate codes without moving their first position", () => {
  const entries = [
    { kod: "NS", nazev: "Updated court" },
    { kod: "CUSTOM", nazev: "First name" },
    { kod: "CUSTOM", nazev: "Last name" },
  ];
  const before = structuredClone(entries);
  const extras = buildCourtMapFromEntries([]);
  const result = buildCourtMapFromEntries(entries);
  expect(result["NS"]).toBe("Updated court");
  expect(result["CUSTOM"]).toBe("Last name");
  expect(Object.keys(result)).toEqual([...Object.keys(extras), "CUSTOM"]);
  expect(entries).toEqual(before);
});

describe("resolveCourtCode", () => {
  const courtMap = {
    KSSCEUL: "Krajský soud Ústí nad Labem",
    MSPHAAB: "Městský soud v Praze",
    OSPHA09: "Obvodní soud Praha 9",
    OSSCEDC: "Okresní soud Děčín",
    OSSTCME: "Okresní soud Mělník",
  };

  test("matches diacritics-insensitive court names", () => {
    expect(resolveCourtCode("melnik", courtMap)).toBe("OSSTCME");
  });

  test("matches common shorthand with code prefixes", () => {
    expect(resolveCourtCode("OS Decin", courtMap)).toBe("OSSCEDC");
    expect(resolveCourtCode("decin os", courtMap)).toBe("OSSCEDC");
    expect(resolveCourtCode("ms praha", courtMap)).toBe("MSPHAAB");
  });

  test("matches short city district queries", () => {
    expect(resolveCourtCode("praha 9", courtMap)).toBe("OSPHA09");
  });

  test("returns null for unknown names", () => {
    expect(resolveCourtCode("neexistujici soud", courtMap)).toBeNull();
  });

  test("returns null for generic-only court queries", () => {
    expect(resolveCourtCode("okresni soud", courtMap)).toBeNull();
    expect(resolveCourtCode("soud", courtMap)).toBeNull();
  });

  test("does not misclassify plain city names as explicit court codes", () => {
    expect(isCourtCode("melnik")).toBe(false);
    expect(isCourtCode("decin")).toBe(false);
    expect(isCourtCode("OSSCEDC")).toBe(true);
    expect(isCourtCode("OSPHA09")).toBe(true);
    expect(isCourtCode("NS")).toBe(true);
  });
});

describe("court lookup ranking and literal matching", () => {
  test("keeps first-listed ties and exact names ahead of containment", () => {
    expect(
      resolveCourtCode("Mělník", { OSFIRST: "Mělník", OSSECOND: "Mělník" }),
    ).toBe("OSFIRST");
    expect(
      resolveCourtCode("Mělník", {
        OSFIRST: "Mělník centrum",
        OSSECOND: "Mělník",
      }),
    ).toBe("OSSECOND");
  });

  test("exact lookups reject ambiguous names and partial court labels", () => {
    const courts = {
      OSFIRST: "Okresní soud v Děčíně",
      OSSECOND: "Okresní soud v Děčíně",
      KSTHIRD: "Krajský soud Ústí nad Labem",
    };
    expect(resolveCourtCode("osfirst", courts, { match: "exact" })).toBe(
      "OSFIRST",
    );
    expect(
      resolveCourtCode("Krajský soud Ústí nad Labem", courts, {
        match: "exact",
      }),
    ).toBe("KSTHIRD");
    expect(
      resolveCourtCode("Okresní soud v Děčíně", courts, { match: "exact" }),
    ).toBeNull();
    expect(resolveCourtCode("Ústí", courts, { match: "exact" })).toBeNull();
    expect(
      resolveCourtCode("Okresní soud Ústí nad Labem", courts, {
        match: "exact",
      }),
    ).toBeNull();
  });

  test("matches inflected Czech cities and punctuation after existing normalization", () => {
    expect(resolveCourtCode("Praze", { OSPHA: "Obvodní soud Praha" })).toBe(
      "OSPHA",
    );
    expect(
      resolveCourtCode("Mělník, sever", { OSAAA: "Okresní soud Mělník sever" }),
    ).toBe("OSAAA");
  });

  test("treats regex punctuation literally and retains astral text", () => {
    expect(resolveCourtCode("a.b", { OSAAA: "axb", OSBBB: "a.b" })).toBe(
      "OSBBB",
    );
    expect(resolveCourtCode("𐍈", { OSAAA: "𐍈 sever" })).toBe("OSAAA");
  });

  test("has no match for empty vocabularies or empty queries", () => {
    expect(resolveCourtCode("Mělník", {})).toBeNull();
    expect(resolveCourtCode("", { OSAAA: "Mělník" })).toBeNull();
  });
});

test("court name ranking agrees with the literal prefix and containment oracle", async () => {
  const character = fc.constantFrom("a", "b", "ř", "𐍈", ".");
  const name = fc
    .array(character, { minLength: 1, maxLength: 12 })
    .map((parts) => parts.join(""));
  await assertProperty(
    "court name ranking agrees with the literal prefix and containment oracle",
    fc.property(
      character,
      fc.array(name, { maxLength: 12 }),
      (query, names) => {
        const normalizedQuery = normalizeCourtQuery(query);
        const courts = Object.fromEntries(
          names.map((value, index) => [`OS${index}`, value]),
        );
        let expected: string | null = null;
        let bestScore = Number.NEGATIVE_INFINITY;
        for (const [code, value] of Object.entries(courts)) {
          const normalizedName = normalizeCourtQuery(value);
          let score = Number.NEGATIVE_INFINITY;
          if (normalizedName === normalizedQuery) {
            score = 1200;
          } else if (normalizedName.startsWith(normalizedQuery)) {
            score = 800 + normalizedQuery.length / normalizedName.length;
          } else if (normalizedName.includes(normalizedQuery)) {
            score = 600 + normalizedQuery.length / normalizedName.length;
          }
          if (score > bestScore) {
            bestScore = score;
            expected = code;
          }
        }
        expect(resolveCourtCode(query, courts)).toBe(expected);
      },
    ),
  );
});

test("court matching normalizes unpaired UTF-16 units at the query boundary", () => {
  // The matching boundary replaces lone surrogates so both sides use Unicode scalars.
  const query = "\ud800";
  const name = "\ud801abc";
  expect(normalizeCourtQuery(query)).toBe("\ufffd");
  expect(normalizeCourtQuery(name)).toBe("\ufffdabc");
  expect(normalizeCourtQuery("𐍈")).toBe("𐍈");
  expect(resolveCourtCode(query, { OSAAA: name })).toBe("OSAAA");
  expect(resolveCourtCode("\ufffd", { OSAAA: name })).toBe("OSAAA");
});
