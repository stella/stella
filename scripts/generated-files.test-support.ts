import { panic } from "better-result";
import { readFileSync } from "node:fs";

// Shared by the generator manifest tests and their depth tests.
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The non-negated inputs turbo.json declares for a `@stll/web` task. */
export const generationInputs = (name: string) => {
  const config: unknown = Bun.JSONC.parse(
    readFileSync(new URL("../turbo.json", import.meta.url), "utf-8"),
  );
  if (!isRecord(config) || !isRecord(config["tasks"])) {
    panic("Turbo configuration has no tasks");
  }
  const task = config["tasks"][`@stll/web#${name}`];
  if (!isRecord(task) || !Array.isArray(task["inputs"])) {
    panic(`Missing generation task inputs for ${name}`);
  }
  return task["inputs"]
    .map((input: unknown) => {
      if (typeof input !== "string") {
        panic("Generation task input must be a glob");
      }
      return input;
    })
    .filter((input) => !input.startsWith("!"));
};
