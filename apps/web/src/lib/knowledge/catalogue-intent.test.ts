import { expect, test } from "bun:test";
import * as v from "valibot";

import {
  playbooksIntentSearchSchema,
  starterIntentHref,
} from "./catalogue-intent";

test("starter links round-trip within the catalogue id grammar", () => {
  for (const starter of ["nda", "a-1", "x".repeat(64)]) {
    const url = new URL(starterIntentHref(starter), "https://example.com");
    const search = v.parse(
      playbooksIntentSearchSchema,
      Object.fromEntries(url.searchParams),
    );
    expect(search.starter).toBe(starter);
    expect(search.intent).toBe("useStarter");
  }
  for (const starter of ["", "NDA", "1a", "a/b", "x".repeat(65)]) {
    expect(
      v.parse(playbooksIntentSearchSchema, { starter }).starter,
    ).toBeUndefined();
    expect(() => starterIntentHref(starter)).toThrow(v.ValiError);
  }
});
