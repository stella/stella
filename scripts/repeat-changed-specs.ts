// bun scripts/repeat-changed-specs.ts select --base <commit>
//   The browser specs this pull request adds or changes, for
//   repeat-changed-specs.yml.
// bun scripts/repeat-changed-specs.ts report --results <file>
//   What the repeated runs of those specs showed. Never fails for a failed
//   test: the workflow reports and decides nothing.

import { panic, Result } from "better-result";
import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import * as v from "valibot";

import { gitIn } from "../packages/scripts/src/git-objects";

const root = path.resolve(import.meta.dir, "..");
const SPEC = /^apps\/web\/e2e\/specs\/[^/]+\.spec\.ts$/u;
/** Playwright runs these in projects of their own, with other settings. */
const OWN_PROJECT =
  /\/(?:route-smoke|heap-growth-canary|docked-chat-geometry)\.spec\.ts$/u;

/** The changed specs, as paths Playwright takes from `apps/web`. */
export const specsToRepeat = (changedFiles: readonly string[]) =>
  changedFiles
    .filter((file) => SPEC.test(file) && !OWN_PROJECT.test(file))
    .map((file) => file.replace(/^apps\/web\//u, ""))
    .toSorted();

const resultSchema = v.looseObject({
  status: v.optional(v.string()),
  errors: v.optional(
    v.array(v.looseObject({ message: v.optional(v.string()) })),
    [],
  ),
});
const specSchema = v.looseObject({
  title: v.string(),
  file: v.string(),
  line: v.number(),
  tests: v.array(v.looseObject({ results: v.array(resultSchema) })),
});
type Suite = {
  title: string;
  specs?: v.InferOutput<typeof specSchema>[] | undefined;
  suites?: Suite[] | undefined;
};
const suiteSchema: v.GenericSchema<unknown, Suite> = v.looseObject({
  title: v.string(),
  specs: v.optional(v.array(specSchema)),
  suites: v.optional(v.array(v.lazy(() => suiteSchema))),
});
const reportSchema = v.looseObject({ suites: v.array(suiteSchema) });

export type RepeatedTest = {
  name: string;
  place: string;
  /** One entry for each attempt that finished, in the order they ran. */
  attempts: { failed: boolean; error: string }[];
};

// Playwright colours its messages.
const ANSI = new RegExp(`${String.fromCodePoint(27)}\\[[0-9;]*m`, "gu");
const plain = (text: string) => text.replaceAll(ANSI, "").trim();

/** The attempts of each test. One that was cut off or skipped says nothing. */
export const repeatedTests = (json: unknown): RepeatedTest[] => {
  const tests = new Map<string, RepeatedTest>();
  const visit = (suite: Suite, above: readonly string[]) => {
    for (const spec of suite.specs ?? []) {
      const place = `${spec.file}:${String(spec.line)}`;
      const name = [...above, spec.title].join(" › ");
      const key = `${place} ${name}`;
      const known = tests.get(key) ?? { name, place, attempts: [] };
      for (const { status, errors } of spec.tests.flatMap(
        ({ results }) => results,
      )) {
        if (status === "passed") {
          known.attempts.push({ failed: false, error: "" });
        } else if (status === "failed" || status === "timedOut") {
          known.attempts.push({
            failed: true,
            error: plain(errors.at(0)?.message ?? status),
          });
        }
      }
      tests.set(key, known);
    }
    for (const inner of suite.suites ?? []) {
      visit(inner, [...above, inner.title]);
    }
  };
  // The outermost suites are the files, which the place already names.
  for (const file of v.parse(reportSchema, json).suites) {
    visit(file, []);
  }
  return [...tests.values()];
};

/** Nothing for a missing report, or one the time limit cut in half. */
export const readResults = (file: string): RepeatedTest[] | undefined => {
  const read = Result.try(() =>
    repeatedTests(JSON.parse(readFileSync(file, "utf-8"))),
  );
  return read.isOk() ? read.value : undefined;
};

const failedAttempts = ({ attempts }: RepeatedTest) =>
  attempts.flatMap(({ failed }, index) => (failed ? [index + 1] : []));

/** A test that failed in some attempts and passed in others. */
const isUnsteady = (test: RepeatedTest) => {
  const failed = failedAttempts(test).length;
  return failed > 0 && failed < test.attempts.length;
};

const ERROR_LINES = 12;

export const report = (tests: readonly RepeatedTest[] | undefined) => {
  const heading = "## Changed browser specs, repeated (report only)";
  if (!tests) {
    return [
      heading,
      "",
      "The specs did not run to a readable result, so this says nothing.",
      "",
    ];
  }
  const failed = tests.filter((test) => failedAttempts(test).length > 0);
  const ran = tests
    .map((test) => test.attempts.length)
    .filter((count) => count > 0)
    .toSorted((left, right) => left - right);
  const fewest = ran.at(0) ?? 0;
  return [
    heading,
    "",
    `${String(ran.length)} tests ran at least ${String(fewest)} times each; ${String(failed.length)} failed at least once. ${String(tests.length - ran.length)} were skipped or cut off by the time limit.`,
    ...failed.flatMap((test) => [
      "",
      `### ${test.name}`,
      "",
      `\`${test.place}\` failed in attempt ${failedAttempts(test).join(", ")} of ${String(test.attempts.length)}. ${
        isUnsteady(test)
          ? "It passes and fails on the same code: in the merge queue it stops other pull requests."
          : "It failed every time."
      }`,
      "",
      "```text",
      ...(test.attempts.find((attempt) => attempt.failed)?.error ?? "")
        .replaceAll("```", "'''")
        .split("\n")
        .slice(0, ERROR_LINES),
      "```",
    ]),
    "",
    "The attempts share one seeded stack and run two at a time, so they can also disturb each other in a way the merge queue does not. A changed helper repeats nothing.",
    "",
  ];
};

const escaped = (text: string) =>
  text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");

/** One line on the pull request for each test that failed. */
export const annotations = (tests: readonly RepeatedTest[]) =>
  tests
    .filter((test) => failedAttempts(test).length > 0)
    .map(
      (test) =>
        `::warning title=Browser test failed when repeated::${escaped(
          `${test.place} ${test.name}: attempt ${failedAttempts(test).join(", ")} of ${String(test.attempts.length)}. ${
            test.attempts
              .find((attempt) => attempt.failed)
              ?.error.split("\n")
              .at(0) ?? ""
          }`,
        )}`,
    );

const appendTo = (variable: string, text: string) => {
  const file = process.env[variable];
  if (file) {
    appendFileSync(file, text);
  } else {
    process.stdout.write(text);
  }
};

const changedSince = (base: string) => {
  const result = gitIn(root)([
    "diff",
    "--name-only",
    "--no-renames",
    "--diff-filter=AM",
    "-z",
    base,
    "HEAD",
  ]);
  return result.type === "ok"
    ? new TextDecoder().decode(result.output).split("\0").filter(Boolean)
    : panic(`git diff failed: ${result.detail}`);
};

if (import.meta.main) {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { base: { type: "string" }, results: { type: "string" } },
  });
  const usage =
    "Usage: bun scripts/repeat-changed-specs.ts select --base <commit> | report --results <file>";
  const command = positionals.at(0);
  if (command === "select") {
    const specs = specsToRepeat(changedSince(values.base ?? panic(usage)));
    appendTo("GITHUB_OUTPUT", `specs=${specs.join(" ")}\n`);
  } else if (command === "report") {
    const tests = readResults(values.results ?? panic(usage));
    appendTo("GITHUB_STEP_SUMMARY", report(tests).join("\n"));
    for (const line of annotations(tests ?? [])) {
      process.stdout.write(`${line}\n`);
    }
  } else {
    panic(usage);
  }
}
