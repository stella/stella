import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import { updateMemoryPreferencesBodySchema } from "@/api/handlers/memories/preferences";

describe("memory preferences request boundary", () => {
  test("accepts only on and paused read modes", () => {
    expect(v.is(updateMemoryPreferencesBodySchema, { readMode: "on" })).toBe(
      true,
    );
    expect(
      v.is(updateMemoryPreferencesBodySchema, { readMode: "paused" }),
    ).toBe(true);
    expect(v.is(updateMemoryPreferencesBodySchema, { readMode: "off" })).toBe(
      false,
    );
    expect(v.is(updateMemoryPreferencesBodySchema, {})).toBe(false);
  });
});
