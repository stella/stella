// The part's own account of its files: what was planned, what ran, what was judged.
import { Glob } from "bun";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const [partsPath = "", part = "", directory = "", exit = "", seconds = ""] =
  process.argv.slice(2);
const { engine, files } = JSON.parse(readFileSync(partsPath, "utf-8"))[
  Number(part)
];

const attribute = (tag: string, name: string) =>
  new RegExp(`\\s${name}="([^"]*)"`, "u").exec(tag)?.at(1);
const count = (tag: string, name: string) => Number(attribute(tag, name) ?? 0);

// Only a file that ran to its end has a suite of its own in the JUnit report.
const suites = new Map<
  string,
  { failures: number; skipped: number; tests: number }
>();
const junit = path.join(directory, "junit.xml");
if (existsSync(junit)) {
  for (const [tag] of readFileSync(junit, "utf-8").matchAll(
    /<testsuite\b[^>]*>/gu,
  )) {
    const file = attribute(tag, "file");
    if (file === undefined || attribute(tag, "name") !== file) {
      continue;
    }
    const known = suites.get(file) ?? { failures: 0, skipped: 0, tests: 0 };
    suites.set(file, {
      failures: known.failures + count(tag, "failures") + count(tag, "errors"),
      skipped: known.skipped + count(tag, "skipped"),
      tests: known.tests + count(tag, "tests"),
    });
  }
}

const lines = [];
const unreadable = [];
for (const file of new Glob("lines/*.jsonl").scanSync(directory)) {
  for (const line of readFileSync(path.join(directory, file), "utf-8")
    .split("\n")
    .filter(Boolean)) {
    try {
      lines.push(JSON.parse(line));
    } catch {
      unreadable.push(file);
    }
  }
}
const tallies = lines.filter(({ kind }) => kind === "file");

const state = (file: string) => {
  const suite = suites.get(file);
  if (suite === undefined) {
    return "ended early or never started";
  }
  if (suite.tests === suite.skipped) {
    return "no test was run";
  }
  return suite.failures > 0 ? "ran with failures" : "ran";
};
const rows = files.map((file: string) => {
  const own = tallies.filter((tally) => `src/${tally.file}` === file);
  const sum = (answer: string, verdicts: string[]) =>
    own.reduce(
      (total, tally) =>
        total +
        verdicts.reduce((all, verdict) => all + tally[answer][verdict], 0),
      0,
    );
  return {
    file,
    state: state(file),
    ...suites.get(file),
    operations: [...new Set(own.flatMap(({ operations }) => operations))],
    requests: own.reduce((total, { requests }) => total + requests, 0),
    watchMs: own.reduce((total, { watchMs }) => total + watchMs, 0),
    judged: {
      failed: sum("failed", ["clean", "left"]),
      refused: sum("refused", ["clean", "left"]),
    },
    notJudged: {
      failed: sum("failed", ["shared", "unread"]),
      refused: sum("refused", ["shared", "unread"]),
    },
  };
});
await Bun.write(
  path.join(directory, "balance.json"),
  JSON.stringify(
    {
      engine,
      exit: Number(exit),
      part: Number(part),
      planned: files.length,
      rows,
      seconds: Number(seconds),
      timedOut: exit === "124",
      unreadable,
    },
    null,
    1,
  ),
);
