import { expect, test } from "bun:test";
import * as v from "valibot";

import {
  legislationWordingPublicationSchema,
  WORDING_PUBLICATION_ACT_MAX_CHARS,
} from "./legislation-wording-publication";

const admits = (value: unknown) =>
  v.is(legislationWordingPublicationSchema, value);

test("a publication names its day and its act", () => {
  const published = { type: "published", on: "2024-02-09", act: "32011L0083" };
  expect(admits(published)).toBe(true);
  expect(
    admits({
      ...published,
      act: "a".repeat(WORDING_PUBLICATION_ACT_MAX_CHARS),
    }),
  ).toBe(true);

  for (const refused of [
    { type: "published", on: "2024-02-09" },
    { type: "published", act: "32011L0083" },
    { ...published, on: "9.2.2024" },
    { ...published, on: "2024-02-09T00:00:00Z" },
    { ...published, on: "2024-02-30" },
    { ...published, on: "0000-01-01" },
    { ...published, act: "" },
    {
      ...published,
      act: "a".repeat(WORDING_PUBLICATION_ACT_MAX_CHARS + 1),
    },
    { ...published, note: "x" },
  ]) {
    expect(admits(refused)).toBe(false);
  }
});

test("incomplete evidence carries no date that could be read as complete", () => {
  expect(admits({ type: "incomplete-evidence" })).toBe(true);
  expect(admits({ type: "incomplete-evidence", on: "2024-02-09" })).toBe(false);
});
