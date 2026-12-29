// bun scripts/changed-journeys.ts --base <commit>
//   The core journeys this pull request can have broken by its own files, for
//   changed-journeys.yml, with the rule that picked each.

import { panic } from "better-result";
import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

import { gitIn, listCommitBlobs } from "../packages/scripts/src/git-objects";
import {
  flattenMessages,
  parseNestedMessages,
} from "../packages/scripts/src/i18n-check";
import { buildImportGraph } from "./api-test-impact";
import {
  changedTexts,
  isAreaFile,
  type Journey,
  JOURNEY_CAP,
  type JourneySelection,
  selectJourneys,
} from "./changed-journeys-selection";

const root = path.resolve(import.meta.dir, "..");
const git = gitIn(root);

const ENGLISH = "apps/web/src/i18n/namespaces/en";
/** These need a stack that others expect to be without their feature. */
const FLAGGED = "apps/web/e2e/core/flagged/";

const gitText = (...args: string[]) => {
  const result = git(args);
  return result.type === "ok"
    ? new TextDecoder().decode(result.output)
    : panic(`git ${args[0] ?? ""} failed: ${result.detail}`);
};
const paths = (output: string) => output.split("\0").filter(Boolean);

const readHere = (file: string) => readFileSync(path.join(root, file), "utf-8");

/** The specs of the nightly run that share one stack. */
export const coreJourneys = (): Journey[] => {
  const specs = [
    ...new Bun.Glob("apps/web/e2e/core/**/*.{spec,test}.ts").scanSync(root),
  ]
    .filter((spec) => !spec.startsWith(FLAGGED))
    .toSorted();
  const graph = buildImportGraph(root, specs);
  return specs.map((spec) => ({
    spec,
    source: readHere(spec),
    files: new Set([spec, ...graph.closure(spec)]),
  }));
};

const englishAt = (revision: string) => {
  const listed = listCommitBlobs({
    repository: root,
    revision,
    paths: [`${ENGLISH}/`],
  });
  if (listed.type === "failed") {
    return panic(`Cannot list the English texts: ${listed.detail}`);
  }
  if (listed.blobs.length === 0) {
    return panic(`No English texts under ${ENGLISH} at ${revision}`);
  }
  // Keys are unique across the files, because the app merges them.
  return new Map(
    listed.blobs.flatMap(({ file, object }) => [
      ...flattenMessages(
        parseNestedMessages(gitText("cat-file", "blob", object), file),
      ),
    ]),
  );
};

const selectSince = (base: string) => {
  const changedFiles = paths(
    gitText("diff", "--name-only", "--no-renames", "-z", base, "HEAD"),
  );
  const areas = paths(
    gitText(
      "diff",
      "--name-only",
      "--no-renames",
      "--diff-filter=M",
      "-z",
      base,
      "HEAD",
    ),
  ).filter(isAreaFile);
  return selectJourneys({
    journeys: coreJourneys(),
    changedFiles,
    registers: areas.map((file) => ({
      file,
      before: gitText("show", `${base}:${file}`),
      after: gitText("show", `HEAD:${file}`),
    })),
    texts: changedFiles.some((file) => file.startsWith(`${ENGLISH}/`))
      ? changedTexts(englishAt(base), englishAt("HEAD"))
      : [],
    read: readHere,
  });
};

export const report = ({ picked, common }: JourneySelection): string => {
  const rows = [...picked].map(([spec, reasons]) => {
    const why = reasons
      .map(({ rule, because }) => `${rule}: ${because}`)
      .join("; ")
      .replaceAll("|", () => String.raw`\|`);
    return `| ${path.basename(spec)} | ${why} |`;
  });
  let result = "No journey is named by a changed file, entry or text.";
  if (picked.size > JOURNEY_CAP) {
    result = `**Too many: ${String(picked.size)} journeys, over ${String(JOURNEY_CAP)}. None runs here, the nightly run covers them.**`;
  } else if (picked.size > 0) {
    result = `${String(picked.size)} journeys run.`;
  }
  return [
    "## Changed core journeys (report only)",
    "",
    result,
    ...(rows.length > 0
      ? ["", "| Journey | Picked by |", "| --- | --- |", ...rows]
      : []),
    ...common.map(
      ({ key, text, specs }) =>
        `\nNot used, ${String(specs)} journeys name it: ${key}: "${text}"`,
    ),
    "",
    "Left to the nightly run: product code alone, a component that switches to another text, a pattern with operators or other capitals, a register change outside a journey's own entry, the journeys under core/flagged.",
    "",
  ].join("\n");
};

/** The specs to run, as paths Playwright takes from `apps/web`. */
export const journeysToRun = ({ picked }: JourneySelection) =>
  picked.size > JOURNEY_CAP
    ? []
    : [...picked.keys()].map((spec) => spec.replace(/^apps\/web\//u, ""));

const appendTo = (variable: string, text: string) => {
  const file = process.env[variable];
  if (file) {
    appendFileSync(file, text);
  } else {
    process.stdout.write(text);
  }
};

if (import.meta.main) {
  const { values } = parseArgs({ options: { base: { type: "string" } } });
  const selection = selectSince(
    values.base ??
      panic("Usage: bun scripts/changed-journeys.ts --base <commit>"),
  );
  const specs = journeysToRun(selection);
  appendTo("GITHUB_STEP_SUMMARY", report(selection));
  appendTo("GITHUB_OUTPUT", `specs=${specs.join(" ")}\n`);
}
