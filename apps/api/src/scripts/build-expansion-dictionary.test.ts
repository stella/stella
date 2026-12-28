import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

const build = (minDocumentFrequency: string) => {
  const run = Bun.spawnSync({
    cmd: [
      process.execPath,
      fileURLToPath(new URL("build-expansion-dictionary.ts", import.meta.url)),
      "--language",
      "cs",
      "--min-df",
      minDocumentFrequency,
      // Refused after the frequency is read, so no accepted one starts a build.
      "--max-vocabulary",
      "0",
    ],
    env: process.env,
  });
  return { exitCode: run.exitCode, stderr: run.stderr.toString() };
};

// timeout: starts the script in a process of its own, twice.
test("a document frequency under the lowest one is refused", () => {
  const refused = build("9");
  expect(refused.exitCode).toBe(2);
  expect(refused.stderr).toContain("--min-df must be at least 10, got: 9");

  const accepted = build("10");
  expect(accepted.exitCode).toBe(2);
  expect(accepted.stderr).toContain("--max-vocabulary must be");
  expect(accepted.stderr).not.toContain("--min-df must be");
}, 60_000);
