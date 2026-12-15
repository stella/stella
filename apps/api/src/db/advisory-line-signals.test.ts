import { describe, expect, test } from "bun:test";

import { advisoryLineChannel } from "@/api/db/advisory-line-signals";

/** Postgres truncates identifiers, channel names included, past this. */
const POSTGRES_IDENTIFIER_BYTES = 63;

const bytes = (text: string) => new TextEncoder().encode(text).length;

describe("advisoryLineChannel", () => {
  test("every line name fits the identifier limit, at it and far past it", () => {
    const names = [
      "",
      "case_law",
      "x".repeat(POSTGRES_IDENTIFIER_BYTES - 1),
      "x".repeat(POSTGRES_IDENTIFIER_BYTES),
      "x".repeat(POSTGRES_IDENTIFIER_BYTES + 1),
      "x".repeat(4096),
      // Two-byte characters: 63 of them are 126 bytes.
      "č".repeat(POSTGRES_IDENTIFIER_BYTES),
    ];
    for (const name of names) {
      const channel = advisoryLineChannel(name, name);
      expect(bytes(channel)).toBeLessThanOrEqual(POSTGRES_IDENTIFIER_BYTES);
      // A plain lower-case identifier, so LISTEN and pg_notify agree on it.
      expect(channel).toMatch(/^[a-z0-9_]+$/u);
    }
  });

  test("names that agree in their first 63 bytes still get their own channels", () => {
    const prefix = "x".repeat(POSTGRES_IDENTIFIER_BYTES);
    expect(advisoryLineChannel(`${prefix}a`, "key")).not.toBe(
      advisoryLineChannel(`${prefix}b`, "key"),
    );
    expect(advisoryLineChannel("line", `${prefix}a`)).not.toBe(
      advisoryLineChannel("line", `${prefix}b`),
    );
  });

  test("the line and the key cannot run into each other", () => {
    expect(advisoryLineChannel("ab", "c")).not.toBe(
      advisoryLineChannel("a", "bc"),
    );
  });

  // The holder and its waiters run in different processes, so the hash must
  // not be seeded per process: the lane's channel is pinned here.
  test("the channel is the same in every process", () => {
    expect(advisoryLineChannel("case_law", "case_law:maintenance")).toBe(
      "advisory_line_30ndkbp7ki0j",
    );
  });
});
