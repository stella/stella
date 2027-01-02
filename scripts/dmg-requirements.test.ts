import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const read = (name: string) =>
  readFileSync(
    new URL(`../apps/desktop/dmg/${name}`, import.meta.url),
    "utf-8",
  );

const requirementLines = (source: string) =>
  source
    .replaceAll("\\\n", " ")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));

describe("disk image builder requirements", () => {
  const inputs = requirementLines(read("requirements.in"));
  const locked = requirementLines(read("requirements.txt"));

  test("locks every input pin at the same version", () => {
    expect(inputs.length).toBeGreaterThan(0);
    const lockedPins = locked.map((line) => line.split(/\s/u).at(0));
    for (const input of inputs) {
      expect(input).toMatch(/^[a-z0-9-]+==[\w.+!]+$/u);
      expect(lockedPins).toContain(input);
    }
  });

  test("hashes every locked requirement", () => {
    for (const line of locked) {
      expect(line).toMatch(
        /^[a-z0-9-]+==\S+(?: ;[^-]+)?(?:\s+--hash=sha256:[0-9a-f]{64})+$/u,
      );
    }
  });
});
