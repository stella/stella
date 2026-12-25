import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { isBootstrapTokenMatch } from "@/api/lib/selfhost-auth";

describe("self-host bootstrap token", () => {
  test("matches only the configured token", () => {
    const expected = "example-bootstrap-token";
    expect(isBootstrapTokenMatch({ candidate: expected, expected })).toBe(true);
    for (const candidate of [
      "",
      "example-bootstrap-toke",
      "example-bootstrap-token ",
      "Example-bootstrap-token",
      "different-bootstrap-token",
    ]) {
      expect(isBootstrapTokenMatch({ candidate, expected })).toBe(false);
    }
  });

  test("is compared in constant time", () => {
    // oxlint-disable-next-line no-source-text-assertion/no-source-text-assertion -- a comparison that stops early returns the same answer, so only the text shows it
    const source = readFileSync(
      path.join(import.meta.dir, "../../lib/selfhost-auth.ts"),
      "utf-8",
    );
    expect(source).toContain(
      "return timingSafeEqual(candidateHash, expectedHash);",
    );
  });
});
