import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { agentInputNormalizationMetadata, normalizeAgentInput } from "./schema";
import { normalizeSlug } from "./slug";

const slug = fc
  .array(
    fc.constantFrom(...Array.from("abcdefghijklmnopqrstuvwxyz0123456789-")),
    {
      minLength: 1,
      maxLength: 100,
    },
  )
  .map((characters) => characters.join(""));
const whitespace = fc
  .array(fc.constantFrom(" ", "\t", "\n", "\r", "\u00a0", "\u2003"), {
    maxLength: 10,
  })
  .map((characters) => characters.join(""));

test("slug spelling preserves identity and trims only outer whitespace", async () => {
  await assertProperty(
    "slug spelling preserves identity and trims only outer whitespace",
    fc.property(slug, whitespace, whitespace, (value, before, after) => {
      const input = `${before}${value}${after}`;
      const result = normalizeSlug(input);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value).toBe(value);
        expect(result.note !== undefined).toBe(input !== value);
        expect(normalizeSlug(result.value)).toEqual({ ok: true, value });
      }
    }),
  );
});

test("the note shows where a long spelling differs", () => {
  // The quoted slug fills the 80 characters a note quotes from its start.
  const fits = "a".repeat(78);
  expect(normalizeSlug(`${fits} `)).toEqual({
    ok: true,
    value: fits,
    note: `Read "${fits} … as "${fits}".`,
  });
  const long = "a".repeat(100);
  expect(normalizeSlug(`${long} `)).toEqual({
    ok: true,
    value: long,
    note: `Read …${"a".repeat(40)} " as …${"a".repeat(40)}".`,
  });
  expect(normalizeSlug(long)).toEqual({ ok: true, value: long });
});

test("slug normalization refuses changes to token identity", async () => {
  await assertProperty(
    "slug normalization refuses changes to token identity",
    fc.property(
      slug,
      fc.constantFrom("A", " ", "_", "/", "é", "💼"),
      (value, invalid) => {
        expect(normalizeSlug(`${value}${invalid}${value}`).ok).toBe(false);
      },
    ),
  );
  for (const input of [null, 1, {}, [], "", " \t"]) {
    expect(normalizeSlug(input).ok).toBe(false);
  }
});

test("slug dispatch and guidance use the shared reader", () => {
  const schema = {
    type: "string",
    ...agentInputNormalizationMetadata({ kind: "slug" }),
  };
  expect(schema.description).toContain("outer whitespace is trimmed");
  expect(normalizeAgentInput({ schema, value: " org-123 " })).toEqual({
    ok: true,
    value: "org-123",
    notes: ['Read " org-123 " as "org-123".'],
  });
  expect(normalizeAgentInput({ schema, value: "Org-123" })).toMatchObject({
    ok: false,
    issues: [{ expected: "a lowercase slug" }],
  });
});
