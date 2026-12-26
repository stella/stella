import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import * as secretBrands from "@/api/lib/secret-brands";

describe("secret guardrails", () => {
  test("the brands module offers no way to mint a secret from a string but its schema", () => {
    expect(Object.keys(secretBrands)).toEqual(["secretSchema"]);
  });

  test("the decrypt boundary parses the brand instead of casting it", () => {
    // oxlint-disable-next-line no-source-text-assertion/no-source-text-assertion -- a cast and a parse return the same string, so only the text tells them apart
    const source = readFileSync(
      path.join(import.meta.dir, "../../lib/mcp-upstream/crypto.ts"),
      "utf-8",
    );
    expect(source).toContain("v.parse(secretSchema, value)");
    expect(source).not.toContain("value as Secret<K>");
  });
});
