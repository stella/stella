import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";
import { foldSearchMatchText } from "@stll/text-normalize";

import { rankBySearchQuery } from "@/i18n/search-rank.logic";

const rank = (items: readonly string[], query: string) =>
  rankBySearchQuery({ items, query, fields: (item) => [item] });

test("the whole name comes first, then its start, a word's start, the inside", () => {
  expect(
    rank(["Czechoslovakia", "New Slo", "Slovakia", "Slo", "Austria"], "slo"),
  ).toEqual(["Slo", "Slovakia", "New Slo", "Czechoslovakia"]);
});

test("equal matches keep the order they came in", () => {
  expect(rank(["Slovenia", "Slovakia"], "slov")).toEqual([
    "Slovenia",
    "Slovakia",
  ]);
});

test("case and accents make no difference", () => {
  expect(rank(["Česko", "Čína"], "cesko")).toEqual(["Česko"]);
  expect(rank(["Åland Islands"], "aland")).toEqual(["Åland Islands"]);
});

test("a blank query keeps every item in its order", () => {
  expect(rank(["Malta", "Austria"], " ")).toEqual(["Malta", "Austria"]);
});

const forms = (items: readonly string[], query: string) =>
  rankBySearchQuery({
    items,
    query,
    matching: "word-forms",
    fields: (item) => [item],
  });

test("another form of a word is found only where asked for, and last", () => {
  const items = ["Datové schránky", "Datová schránka"];
  expect(rank(items, "datová schránka")).toEqual(["Datová schránka"]);
  expect(forms(items, "datová schránka")).toEqual([
    "Datová schránka",
    "Datové schránky",
  ]);
  expect(forms(["Security emails"], "e-mail")).toEqual(["Security emails"]);
});

test("short words and other words are no forms of each other", () => {
  expect(forms(["Role", "Roll"], "rolf")).toEqual([]);
  expect(forms(["Fakturace", "Exportieren"], "faktúra export")).toEqual([]);
  expect(forms(["Datové schránky"], "datová smlouva")).toEqual([]);
});

type Named = { code: string; name: string };

const search = ({
  countries,
  query,
}: {
  countries: readonly Named[];
  query: string;
}) =>
  rankBySearchQuery({
    items: countries,
    query,
    fields: ({ code, name }) => [name, code],
  });

describe("a search over a name and a code", () => {
  const countries = [
    { code: "CZ", name: "Česká republika" },
    { code: "SK", name: "Slovensko" },
    { code: "TR", name: "İstanbul" },
    { code: "X[", name: "Novákovým (Česko)" },
  ];

  test("trims the query and matches name or code", () => {
    expect(
      search({
        countries,
        query: "  ČESK  ",
      }),
    ).toEqual(countries.slice(0, 1).concat(countries.slice(3, 4)));
    expect(
      search({
        countries,
        query: "cz",
      }),
    ).toEqual(countries.slice(0, 1));
    expect(
      search({
        countries,
        query: "  ",
      }),
    ).toEqual(countries);
    expect(search({ countries: [], query: "cz" })).toEqual([]);
  });

  test("ignores accents and case, keeps punctuation literal and fields apart", () => {
    expect(
      search({
        countries,
        query: "cesk",
      }),
    ).toEqual(countries.slice(0, 1).concat(countries.slice(3, 4)));
    expect(
      search({
        countries,
        query: "NOVAKOV",
      }),
    ).toEqual(countries.slice(3, 4));
    expect(
      search({
        countries,
        query: "novákov",
      }),
    ).toEqual(countries.slice(3, 4));
    expect(
      search({
        countries,
        query: "[",
      }),
    ).toEqual(countries.slice(3, 4));
    expect(
      search({
        countries,
        query: "republika cz",
      }),
    ).toEqual([]);
    expect(
      search({
        countries,
        query: "česko x[",
      }),
    ).toEqual([]);
  });

  test("matches replacement scalars for lone surrogates without splitting astral names", () => {
    const options = [
      { name: "a\ud800b", code: "x" },
      { name: "😀", code: "y" },
    ];
    expect(
      search({
        countries: options,
        query: "\udc00",
      }),
    ).toEqual(options.slice(0, 1));
    expect(
      search({
        countries: options,
        query: "�",
      }),
    ).toEqual(options.slice(0, 1));
  });

  test("dotted and dotless I match plain i in every UI locale", () => {
    expect(
      search({
        countries,
        query: "istan",
      }),
    ).toEqual(countries.slice(2, 3));
    expect(
      search({
        countries,
        query: "ISTAN",
      }),
    ).toEqual(countries.slice(2, 3));
  });
});

test("a ranked search keeps exactly the items a text of which matches", async () => {
  const TEST_TEXT_LENGTH = 30;
  const TEST_COUNTRY_COUNT = 10;
  const text = fc
    .array(
      fc.constantFrom(
        "Č",
        "č",
        "á",
        "a",
        "İ",
        "I",
        "ı",
        " ",
        "[",
        ".",
        "😀",
        "\ud800",
        "s",
        "k",
      ),
      { maxLength: TEST_TEXT_LENGTH },
    )
    .map((parts) => parts.join(""));
  const matchesFolded = (field: string, needle: string) =>
    foldSearchMatchText(field.toWellFormed()).includes(
      foldSearchMatchText(needle.trim().toWellFormed()),
    );
  await assertProperty(
    "a ranked search keeps exactly the items a text of which matches",
    fc.property(
      fc.array(fc.record({ name: text, code: text }), {
        maxLength: TEST_COUNTRY_COUNT,
      }),
      text,
      (countries, query) => {
        const found = new Set(search({ countries, query }));
        expect(countries.filter((country) => found.has(country))).toEqual(
          countries.filter(
            ({ name, code }) =>
              matchesFolded(name, query) || matchesFolded(code, query),
          ),
        );
      },
    ),
  );
});
