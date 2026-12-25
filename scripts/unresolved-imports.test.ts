import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { unresolvedSpecifiers } from "./unresolved-imports.ts";

let directory: string;

beforeAll(async () => {
  directory = mkdtempSync(path.join(tmpdir(), "unresolved-imports-"));
  await Bun.write(path.join(directory, "present.ts"), "export const a = 1;");
});

afterAll(() => {
  rmSync(directory, { recursive: true, force: true });
});

// Each text is a syntax error in the other kind of source.
test.each([
  ["component.tsx", "export const View = () => <p>{a}</p>;"],
  ["generic.ts", "export const same = <T>(value: T) => <T>value;"],
])("%s is scanned as the source its name says", async (name, text) => {
  const imports = `import { a } from "./present";
import { b } from "@/api/not-written";
export { a, b };
`;
  await Bun.write(path.join(directory, name), imports + text);
  // The scan of a component adds React's runtime, which this folder lacks.
  const unresolved = unresolvedSpecifiers(name, directory);
  expect(unresolved).toContain("apps/api/src/not-written");
  expect(unresolved).not.toContain("present");
});

test("a source that does not parse is named", async () => {
  await Bun.write(path.join(directory, "broken.ts"), "export const = ;");
  expect(() => unresolvedSpecifiers("broken.ts", directory)).toThrow(
    "Cannot parse broken.ts",
  );
});
