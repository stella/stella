import { expect, test } from "bun:test";

import { resolveAmendmentHref } from "./pending-statute-changes.logic";

test("ELI identifiers use their resolved stored address", () => {
  expect(
    resolveAmendmentHref(
      "eli/cz/sb/2026/159",
      "/law/cze/statutes/159-2026-sb-published-name",
    ),
  ).toBe("/law/cze/statutes/159-2026-sb-published-name");
});

test("an unresolved ELI does not invent a number-only address", () => {
  expect(resolveAmendmentHref("/eli/cz/sb/2026/159", null)).toBe(undefined);
});

test("inert identifiers have no link destination", () => {
  expect(resolveAmendmentHref("publisher-record-159", null)).toBeUndefined();
});

test.each(["eli/at/bgbl/2026/159", "/eli/at/bgbl/2026/159", "/publisher/159"])(
  "an unresolved relative identifier %s remains plain text",
  (identifier) => {
    expect(resolveAmendmentHref(identifier, null)).toBeUndefined();
  },
);

test("an absolute publisher URL stays a link", () => {
  expect(resolveAmendmentHref("https://example.test/2026/159", null)).toBe(
    "https://example.test/2026/159",
  );
});

test("an older reply without an address does not mint a relative ELI link", () => {
  expect(resolveAmendmentHref("eli/cz/sb/2026/159", undefined)).toBeUndefined();
});
