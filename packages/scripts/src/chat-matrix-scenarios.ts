import { panic } from "better-result";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import {
  type JunitTestCase,
  parseJunitTestCases,
  toPosixPath,
} from "./junit-test-cases";

/**
 * The mutation runner selects individual tests with `-t`. When the API or
 * web runner executes a whole file, it checks that every active scenario
 * registered for that file ran.
 */
const MATRIX_FILES = [
  "apps/api/scripts/chat-mutation-matrix.json",
  "apps/api/scripts/sharepoint-mutation-matrix.json",
  "apps/api/scripts/document-mutation-matrix.json",
  "apps/api/scripts/draft-mutation-matrix.json",
];

/** Entry paths are relative to apps/api; one under this prefix lies in the
 *  web app and runs with the web app's test runner. */
export const MATRIX_WEB_PREFIX = "../web/";

export type MutationEntry = {
  behaviour: string;
  file: string;
  fix: string;
  id: string;
  oracle: string;
  reason?: string;
  /** The web scenario replays recorded conversations: record them again
   *  from the mutated tree before it runs. */
  rerecord?: boolean;
  replace: string;
  scenario: { file: string; test: string };
  search: string;
  status: "active" | "pending" | "retired";
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isEntry = (value: unknown): value is MutationEntry => {
  if (!isRecord(value)) {
    return false;
  }
  const scenario = value["scenario"];
  return (
    ["behaviour", "file", "fix", "id", "oracle", "replace", "search"].every(
      (key) => typeof value[key] === "string",
    ) &&
    (value["status"] === "active" ||
      value["status"] === "pending" ||
      value["status"] === "retired") &&
    isRecord(scenario) &&
    typeof scenario["file"] === "string" &&
    typeof scenario["test"] === "string" &&
    (value["reason"] === undefined || typeof value["reason"] === "string") &&
    (value["rerecord"] === undefined || typeof value["rerecord"] === "boolean")
  );
};

export const parseMutationMatrix = (
  matrixPath: string,
  source: string,
): MutationEntry[] => {
  const parsed: unknown = JSON.parse(source);
  const entries = isRecord(parsed) ? parsed["entries"] : undefined;
  if (!Array.isArray(entries) || !entries.every(isEntry)) {
    return panic(`${matrixPath} does not match the entry shape`);
  }
  return entries;
};

const readEntries = (file: string) =>
  parseMutationMatrix(file, readFileSync(file, "utf-8"));

// Follow a behavior across file moves and test renames. Matching a total
// would let an unrelated new entry hide the loss of an existing oracle.
export const missingMutationOutcomes = (
  previous: readonly MutationEntry[],
  current: readonly MutationEntry[],
  targetExists: (file: string) => boolean,
) => {
  const byId = new Map(current.map((entry) => [entry.id, entry]));
  const failures: string[] = [];
  for (const entry of previous) {
    if (entry.status !== "active") {
      continue;
    }
    const now = byId.get(entry.id);
    if (
      now?.oracle === entry.oracle &&
      ((now.status === "active" &&
        ((now.search === entry.search && now.replace === entry.replace) ||
          now.scenario.test === entry.scenario.test)) ||
        (now.status === "retired" &&
          now.reason?.trim() &&
          !targetExists(entry.file) &&
          !targetExists(now.file)))
    ) {
      continue;
    }
    failures.push(
      `${entry.id}: preserve oracle ${entry.oracle} and either the mutation or its test title. Retire only with a reason when the target is removed, including moves from ${entry.file}.`,
    );
  }
  return failures;
};

export const readMutationMatrix = (matrixPath?: string) =>
  matrixPath === undefined
    ? MATRIX_FILES.flatMap((file) =>
        readEntries(path.resolve(import.meta.dir, "../../..", file)),
      )
    : readEntries(matrixPath);

const escapeRegExp = (text: string): string =>
  text.replaceAll(/[.*+?^${}()|[\]\\]/gu, (character) => `\\${character}`);

/**
 * The `-t` filter for exactly one scenario test, inside a describe block or
 * at the top level of its file. Bun matches it against the describe names
 * and the test name joined by spaces.
 */
export const scenarioTestPattern = (test: string): string =>
  `^(?:.* )?${escapeRegExp(test)}$`;

/** An active entry's scenario, its file relative to the package that runs it. */
export type MutationScenario = {
  readonly file: string;
  readonly id: string;
  readonly test: string;
};

/** The active entries whose scenario runs in the api or the web package. */
export const activeMatrixScenarios = (
  entries: readonly MutationEntry[],
  testPackage: "api" | "web",
): MutationScenario[] =>
  entries.flatMap(({ id, scenario, status }) => {
    if (status !== "active") {
      return [];
    }
    const inWeb = scenario.file.startsWith(MATRIX_WEB_PREFIX);
    if (inWeb !== (testPackage === "web")) {
      return [];
    }
    return [
      {
        file: inWeb
          ? scenario.file.slice(MATRIX_WEB_PREFIX.length)
          : scenario.file,
        id,
        test: scenario.test,
      },
    ];
  });

/**
 * Arguments that leave tests or test files out: `-t`, `--only`, and Bun's
 * `--shard`, `--changed` and `--path-ignore-patterns`. Such a run cannot tell
 * a missing scenario test from one it left out, so the matrix check does not
 * apply to it. Pass the caller's arguments, not ones a runner adds itself.
 */
export const narrowsTestSelection = (args: readonly string[]): boolean =>
  args.some(
    (argument) =>
      argument === "-t" ||
      argument === "--only" ||
      /^(?:-t|--test-name-pattern|--shard|--changed|--path-ignore-patterns)(?:=|$)/u.test(
        argument,
      ),
  );

export type MissingScenario = MutationScenario & {
  /** `skipped`: the test ran as skip or todo; `absent`: no test matched. */
  readonly why: "absent" | "skipped";
};

/**
 * The scenarios of `ranFiles` that no test of `testCases` ran. Every file in
 * `ranFiles` ran in full, so a scenario test that is not among its cases was
 * renamed, removed or skipped.
 */
export const missingMatrixScenarios = ({
  ranFiles,
  scenarios,
  testCases,
}: {
  readonly ranFiles: ReadonlySet<string>;
  readonly scenarios: readonly MutationScenario[];
  readonly testCases: readonly Pick<
    JunitTestCase,
    "file" | "fullName" | "skipped"
  >[];
}): MissingScenario[] => {
  const ran = new Set([...ranFiles].map(toPosixPath));
  return scenarios.flatMap((scenario) => {
    const file = toPosixPath(scenario.file);
    if (!ran.has(file)) {
      return [];
    }
    const pattern = new RegExp(scenarioTestPattern(scenario.test), "u");
    const matches = testCases.filter(
      (testCase) =>
        toPosixPath(testCase.file) === file && pattern.test(testCase.fullName),
    );
    if (matches.some(({ skipped }) => !skipped)) {
      return [];
    }
    return [{ ...scenario, why: matches.length === 0 ? "absent" : "skipped" }];
  });
};

/** What to tell the author whose change left an entry without its test. */
export const missingScenarioMessage = (
  missing: readonly MissingScenario[],
): string =>
  [
    `${String(missing.length)} active mutation matrix ${missing.length === 1 ? "entry names a scenario test" : "entries name scenario tests"} that did not run:`,
    ...missing.map(
      ({ file, id, test, why }) =>
        `  ${id}: ${file}: ${JSON.stringify(test)} ${why === "skipped" ? "is skipped" : "matches no test"}`,
    ),
    "Point the entry's scenario.test at the test that now covers its behaviour, or retire it with a reason if its target was removed.",
  ].join("\n");

/**
 * The scenarios a test run checks: none for a property run or a run that
 * leaves tests out, otherwise every active one of the package.
 */
export const matrixScenariosToCheck = ({
  args,
  matrixPath,
  propertyRun,
  testPackage,
}: {
  readonly args: readonly string[];
  readonly matrixPath?: string;
  readonly propertyRun: boolean;
  readonly testPackage: "api" | "web";
}): MutationScenario[] =>
  propertyRun || narrowsTestSelection(args)
    ? []
    : activeMatrixScenarios(readMutationMatrix(matrixPath), testPackage);

/** Whether any of `files` is a scenario file, so its run needs a report. */
export const hasMatrixScenarioFile = (
  scenarios: readonly MutationScenario[],
  files: ReadonlySet<string>,
): boolean => {
  const posixFiles = new Set([...files].map(toPosixPath));
  return scenarios.some(({ file }) => posixFiles.has(toPosixPath(file)));
};

/**
 * Checks a passed run's JUnit report: the failure message when an active
 * scenario of a file it ran in full did not run, otherwise undefined.
 */
export const verifyMatrixScenarios = ({
  junitPath,
  ranFiles,
  scenarios,
}: {
  readonly junitPath: string;
  readonly ranFiles: ReadonlySet<string>;
  readonly scenarios: readonly MutationScenario[];
}): string | undefined => {
  if (!hasMatrixScenarioFile(scenarios, ranFiles)) {
    return undefined;
  }
  if (!existsSync(junitPath)) {
    // Bun exits 0 when it cannot write the report, e.g. into a directory
    // that does not exist.
    return `The test run wrote no JUnit report at ${junitPath}, so the mutation matrix scenarios it ran cannot be checked. Give --reporter-outfile a path in a directory that exists.`;
  }
  const missing = missingMatrixScenarios({
    ranFiles,
    scenarios,
    testCases: parseJunitTestCases(readFileSync(junitPath, "utf-8")),
  });
  return missing.length === 0 ? undefined : missingScenarioMessage(missing);
};
