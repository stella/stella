// Reads a Playwright JSON report and judges only the journeys of this part,
// with the same rules as the nightly reporter: one attempt, ordered evidence.
import { readFileSync } from "node:fs";

import { workflowVerdicts } from "../../apps/web/e2e/core/workflows";

const [report = "", tagList = "", expected = "", repeats = "1"] =
  Bun.argv.slice(2);
const wanted = tagList.split(",");

type Suite = {
  suites?: Suite[];
  specs?: {
    title: string;
    tags: string[];
    tests: {
      expectedStatus: string;
      results: {
        status: string;
        duration: number;
        annotations: { type: string; description?: string }[];
        errors: { message?: string; snippet?: string }[];
      }[];
    }[];
  }[];
};
const parsed: { suites: Suite[]; errors?: { message?: string }[] } = JSON.parse(
  readFileSync(report, "utf-8"),
);
const runs = (function collect(suites: Suite[]): any[] {
  return suites.flatMap((suite) => [
    ...collect(suite.suites ?? []),
    ...(suite.specs ?? []).flatMap((spec) =>
      spec.tests.map((test) => ({
        title: spec.title,
        tags: spec.tags.map((tag) => `@${tag.replace(/^@/u, "")}`),
        ...test,
      })),
    ),
  ]);
})(parsed.suites);

let failed = false;
for (const error of parsed.errors ?? []) {
  failed = true;
  console.log(`REPORT ERROR: ${error.message ?? ""}`);
}
for (const tag of wanted) {
  const mine = runs.filter((run) => run.tags.includes(tag));
  if (mine.length !== Number(repeats)) {
    failed = true;
    console.log(`${tag}: ${mine.length} runs, expected ${repeats}`);
  }
  for (const run of mine) {
    const verdict = workflowVerdicts([run]).find((item) => item.tag === tag);
    const result = run.results.at(0);
    const seconds = ((result?.duration ?? 0) / 1000).toFixed(1);
    const evidence = (result?.annotations ?? [])
      .filter(({ type }: { type: string }) => type.startsWith("core-"))
      .map(({ description, type }: { description?: string; type: string }) =>
        type === "core-evidence" ? description : `(${type} ${description ?? ""})`,
      )
      .join(", ");
    const errors = (result?.errors ?? [])
      // Of the quoted source only the failing line counts as the named check.
      .map(
        ({ message = "", snippet = "" }) =>
          `${message}\n${snippet
            .replaceAll(/\u001B\[[\d;]*m/gu, "")
            .split("\n")
            .filter((line) => line.startsWith(">"))
            .join("\n")}`,
      )
      .join("\n")
      // eslint-disable-next-line no-control-regex
      .replaceAll(/\u001B\[[\d;]*m/gu, "");
    if (expected) {
      const caught = result?.status === "failed" && errors.includes(expected);
      failed ||= !caught;
      console.log(
        `${tag}: ${caught ? "CAUGHT at the named check" : `NOT caught at "${expected}" (${result?.status ?? "no result"})`} ${seconds} s\n${errors}`,
      );
    } else {
      failed ||= verdict?.outcome !== "passed";
      console.log(
        `${tag}: ${verdict?.outcome ?? "unregistered"} ${seconds} s\n  evidence: ${evidence}`,
      );
      for (const failure of verdict?.failures ?? []) {
        console.log(`  ${failure}`);
      }
      if (errors.trim()) {
        console.log(errors);
      }
    }
  }
}
process.exit(failed ? 1 : 0);
