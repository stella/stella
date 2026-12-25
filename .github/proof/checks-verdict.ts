// Judges a run of the check jobs: every failure once, with its place and the
// command that repairs it, and every part that did not run.
//
//   bun checks-verdict.ts <folder>     jobs.json, logs/<job id>.log, repairs/
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { buildDigest, type FailureLine, parseJobs } from "./ci-failure-digest";

const folder = Bun.argv[2] ?? ".";
const read = (file: string) => {
  const full = path.join(folder, file);
  return existsSync(full) ? readFileSync(full, "utf-8") : undefined;
};
const plan: {
  head: string;
  base: string;
  leftOut: string[];
  stoppedByFailure: Record<string, string[]>;
} = JSON.parse(readFileSync(path.join(import.meta.dir, "checks.json"), "utf-8"));
const results: Record<string, string> = JSON.parse(
  process.env["RESULTS"] ?? "{}",
);
const jobs = parseJobs(JSON.parse(read("jobs.json") ?? "[]")).filter(
  ({ name }) => name !== "verdict",
);
const records = buildDigest({
  jobs,
  logFor: ({ id }) => read(`logs/${id}.log`),
  gate: "verdict",
});
const partOf = (job: string) => job.replace(/ \(.*\)$/u, "");

const patched = (read("repairs/files.txt") ?? "").split("\n").filter(Boolean);
/** Generated files a person must look at before taking them. */
const review: {
  written: { id: string; write: string; files: string[] }[];
  notes: string[];
} = JSON.parse(read("repairs/review.json") ?? '{"written":[],"notes":[]}');
const readyForReview = (words: string) =>
  review.written.some(
    ({ write, files }) =>
      files.some((file) => words.includes(file)) ||
      write
        .split(" ")
        .some((word) => /\.[cm]?[jt]s$/u.test(word) && words.includes(word)),
  );
const NAMED_FILE = /(?:^|[\s"'(:])((?:[\w.@-]+\/)+[\w.@-]+\.\w+)/gu;
const repository = path.join(import.meta.dir, "../..");
const namedFile = (messages: readonly string[]) =>
  messages
    .flatMap((message) => [...message.matchAll(NAMED_FILE)])
    .map(([, file]) => file ?? "")
    .find((file) => existsSync(path.join(repository, file)));
/** The commands of the pooled checks, by check name. */
const commands = new Map<string, string>();
const collect = (value: unknown): void => {
  if (Array.isArray(value)) {
    value.forEach(collect);
  } else if (value !== null && typeof value === "object") {
    const { name, run }: { name?: unknown; run?: unknown } = value;
    if (typeof name === "string" && typeof run === "string") {
      commands.set(name, run.trim());
    }
    Object.values(value).forEach(collect);
  }
};
const poolFolder = path.join(import.meta.dir, "../ci-checks");
if (existsSync(poolFolder)) {
  for (const file of readdirSync(poolFolder)) {
    if (file.endsWith(".yml")) {
      collect(Bun.YAML.parse(readFileSync(path.join(poolFolder, file), "utf-8")));
    }
  }
}

const COMMAND = String.raw`(?:bun|bunx|bash|cargo) [^\x60"']+?`;
const HINTS = [
  new RegExp(String.raw`\x60(${COMMAND})\x60`, "gu"),
  new RegExp(
    String.raw`(?:run|rerun|with|using|fix|repair)(?: it)?:? (${COMMAND})(?=[.;,]?$|[.;,] | and | to |\))`,
    "giu",
  ),
];
const ADVICE = /regenerat|refresh|stale|update|out of date|\brun\b|--write|--fix/iu;
const hints = (lines: readonly FailureLine[]) => [
  ...new Set(
    lines
      .filter(({ message }) => ADVICE.test(message))
      .flatMap(({ message }) =>
        HINTS.flatMap((hint) =>
          [...message.matchAll(hint)].map(([, command]) => command ?? ""),
        ),
      )
      .filter((command) => !/retry|--check\b/u.test(command)),
  ),
];

type Failure = {
  place: string;
  text: string[];
  steps: Set<string>;
  jobs: Set<string>;
  repair: string;
};
const failures = new Map<string, Failure>();
const NOISE =
  /^(?:Machine process:|Tasks:|Cached:|Time:|Summary:|Failed:|Code-quality timing:|code-check:|cache (?:miss|hit)|\$ |ERROR run failed|@[\w./-]+#\w+$|[-+] (?:Expected|Received)\b)/u;
for (const { job, step, kind, lines, tests, url } of records) {
  const telling = lines.filter(({ message }) => !NOISE.test(message));
  const placed = telling.filter(({ file }) => file !== undefined);
  const groups = new Map<string, FailureLine[]>();
  for (const line of placed.length > 0 ? placed : telling.slice(0, 8)) {
    const place = line.file ? `${line.file}:${line.line ?? "?"}` : "";
    groups.set(place, [...(groups.get(place) ?? []), line]);
  }
  if (groups.size === 0) {
    groups.set("", lines.slice(0, 8));
  }
  for (const [place, group] of groups) {
    const file = group[0]?.file;
    const own = hints(group);
    const named = own.length > 0 ? own : hints(lines);
    const command = commands.get(step);
    let repair: string;
    if (file !== undefined && patched.includes(file)) {
      repair = "git apply repairs.patch (artifact repairs), or: bun run autofix";
    } else if (named.length > 0) {
      repair = named.join("  |  ");
    } else if (file !== undefined && tests.length > 0) {
      repair = `by hand; check again with: bun test ./${file}`;
    } else if (file !== undefined && kind === "lint") {
      repair = `by hand; check again with: bun scripts/lint.ts ${file}`;
    } else if (command !== undefined && !command.includes("\n")) {
      repair = `by hand; check again with: ${command}`;
    } else {
      repair = "by hand; check again with: bun run verify --fast";
    }
    const text = [
      ...new Set(
        group.map(({ message }) =>
          place === ""
            ? message
            : message.replace(new RegExp(`^(?:\\S+: )?${RegExp.escape(place)}(?::\\d+)?:?\\s*`, "u"), ""),
        ),
      ),
    ].slice(0, 8);
    if (readyForReview([repair, ...text].join("\n"))) {
      repair += "  (written in review.patch, artifact repairs)";
    }
    // Two checks may run the same test: one failure, both checks named.
    const key = JSON.stringify([place === "" ? step : "", place, text]);
    const known = failures.get(key);
    if (known) {
      known.jobs.add(job);
      known.steps.add(step);
      continue;
    }
    failures.set(key, {
      place:
        place === "" ? (namedFile(text) ?? `(no file named) ${url}`) : place,
      text,
      steps: new Set([step]),
      jobs: new Set([job]),
      repair,
    });
  }
}

const stoppedJobs = new Set(
  jobs
    .filter(({ conclusion }) => conclusion === "cancelled" || conclusion === "timed_out")
    .map(({ name }) => name),
);
const isStopped = (job: string) => stoppedJobs.has(job);
const missing: string[] = [];
const notPlanned: string[] = [];
const said = new Set(records.map(({ job }) => partOf(job)));
for (const [part, result] of Object.entries(results)) {
  switch (result) {
    case "success":
      break;
    case "skipped":
      // Its own condition skipped it only if what it waits for succeeded.
      if (
        results["ci-plan"] === "success" &&
        results["generated-sources"] === "success"
      ) {
        notPlanned.push(part);
      } else {
        missing.push(`${part}: what it waits for did not succeed`);
      }
      break;
    default:
      if (!said.has(part) && !jobs.some(({ name }) => partOf(name) === part && isStopped(name))) {
        missing.push(`${part}: ${result || "no result"}, without a failed step`);
      }
  }
}
for (const job of jobs) {
  if (isStopped(job.name)) {
    missing.push(`${job.name}: ${job.conclusion} before its end`);
  }
  const steps = job.steps ?? [];
  const first = steps.findIndex(({ conclusion }) => conclusion === "failure");
  const stopped = new Set(plan.stoppedByFailure[partOf(job.name)] ?? []);
  for (const step of first === -1 ? [] : steps.slice(first + 1)) {
    if (step.conclusion === "skipped" && stopped.has(step.name)) {
      missing.push(`${job.name} / ${step.name}: stopped by the failure before it`);
    }
  }
}
if (Object.keys(results).length === 0 || jobs.length === 0) {
  missing.push("the run's own results could not be read");
}

const red =
  failures.size > 0 ||
  missing.length > 0 ||
  Object.values(results).some(
    (result) => result !== "success" && result !== "skipped",
  );
console.log(`${red ? "RED" : "GREEN"}  ${plan.head} against ${plan.base}`);
let number = 0;
for (const { place, text, steps, jobs: where, repair } of failures.values()) {
  number += 1;
  console.log(`\nFAIL ${number}  ${place}`);
  for (const line of text) {
    console.log(`        ${line}`);
  }
  console.log(`  check   ${[...steps].join("; ")}  [${[...where].join(", ")}]`);
  console.log(`  repair  ${repair}`);
}
if (missing.length > 0) {
  console.log("\nDID NOT RUN (counts as red)");
  for (const line of missing) {
    console.log(`  ${line}`);
  }
}
if (patched.length > 0) {
  console.log("\nPATCH  artifact repairs, repairs.patch changes:");
  for (const file of patched) {
    console.log(`  ${file}`);
  }
}
if (review.written.length > 0) {
  console.log(
    "\nPATCH  artifact repairs, review.patch (after repairs.patch; read it before you take it):",
  );
  for (const { write, files } of review.written) {
    console.log(`  ${files.join(", ")}  from: ${write}`);
  }
}
for (const note of review.notes) {
  console.log(`\nno patch for ${note}`);
}
if (notPlanned.length > 0) {
  console.log(`\nnot needed for this change: ${notPlanned.join(", ")}`);
}
console.log(`left out, suites: ${plan.leftOut.join(", ")}`);
console.log(`RESULT ${failures.size} failures, ${missing.length} parts not run`);
process.exit(red ? 1 : 0);
