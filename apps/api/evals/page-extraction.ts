/**
 * Measures the built-in page reader's main-content extraction against gold
 * article text: word-shingle F1, precision and recall, plus extraction time
 * per page. Calls no model and fetches nothing.
 *
 * The pages are not in the repository. Point `--dir` at a local directory of
 * pairs: `<id>.html` (or `<id>.html.gz`) and `<id>.txt` holding the gold
 * article text.
 *
 *   bun run eval:page-extraction -- --dir ~/data/article-pages
 *   bun run eval:page-extraction -- --dir ~/data/article-pages --worst 15
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

import { Temporal } from "@stll/time";

import { extractMainContent } from "@/api/lib/web-search/page-reader/main-content";

import {
  pageF1,
  quantile,
  scorePages,
  shingleCounts,
  withoutLinkDestinations,
} from "./lib/page-extraction-score";
import type { ShingleCounts } from "./lib/page-extraction-score";

const USAGE =
  "Usage: bun run eval:page-extraction -- --dir <pairs-dir> [--worst <n>]";
const PAGE_URL = "https://page.invalid/";
const HTML_SUFFIXES = [".html.gz", ".html"] as const;

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    dir: { type: "string" },
    worst: { type: "string" },
  },
});
if (values.dir === undefined) {
  process.stderr.write(`${USAGE}\n`);
  process.exit(2);
}
const dir = values.dir;
const worst = Number(values.worst ?? "0");

const readHtml = (file: string): string => {
  const bytes = readFileSync(path.join(dir, file));
  return file.endsWith(".gz")
    ? new TextDecoder().decode(Bun.gunzipSync(bytes))
    : new TextDecoder().decode(bytes);
};

type PageResult = {
  id: string;
  counts: ShingleCounts;
  ms: number;
  outcome: string;
};

const results: PageResult[] = [];
for (const file of readdirSync(dir).toSorted()) {
  const suffix = HTML_SUFFIXES.find((candidate) => file.endsWith(candidate));
  if (suffix === undefined) {
    continue;
  }
  const id = file.slice(0, -suffix.length);
  const gold = readFileSync(path.join(dir, `${id}.txt`), "utf-8");
  const html = readHtml(file);
  const started = Temporal.Now.instant().epochNanoseconds;
  const extraction = extractMainContent({
    html,
    pageUrl: PAGE_URL,
    maxChars: Number.MAX_SAFE_INTEGER,
  });
  const ms =
    Number(Temporal.Now.instant().epochNanoseconds - started) / 1_000_000;
  const predicted =
    extraction.type === "content"
      ? withoutLinkDestinations(extraction.markdown)
      : "";
  results.push({
    id,
    counts: shingleCounts(gold, predicted),
    ms,
    outcome:
      extraction.type === "content" ? extraction.source : extraction.type,
  });
}

if (results.length === 0) {
  process.stderr.write(`No <id>.html[.gz] + <id>.txt pairs in ${dir}\n`);
  process.exit(1);
}

const score = scorePages(results.map(({ counts }) => counts));
const times = results.map(({ ms }) => ms).toSorted((a, b) => a - b);
const outcomes = new Map<string, number>();
for (const { outcome } of results) {
  outcomes.set(outcome, (outcomes.get(outcome) ?? 0) + 1);
}

const lines = [
  `pages      ${results.length}`,
  `F1         ${score.f1.toFixed(3)}`,
  `precision  ${score.precision.toFixed(3)}`,
  `recall     ${score.recall.toFixed(3)}`,
  `time p50   ${quantile(times, 0.5).toFixed(1)} ms`,
  `time p95   ${quantile(times, 0.95).toFixed(1)} ms`,
  `time max   ${(times.at(-1) ?? 0).toFixed(1)} ms`,
  `outcomes   ${[...outcomes].map(([name, count]) => `${name}=${count}`).join(" ")}`,
];
if (worst > 0) {
  lines.push("", "worst pages (F1, outcome, id):");
  for (const page of results
    .toSorted((a, b) => pageF1(a.counts) - pageF1(b.counts))
    .slice(0, worst)) {
    lines.push(
      `  ${pageF1(page.counts).toFixed(3)}  ${page.outcome.padEnd(18)} ${page.id}`,
    );
  }
}
process.stdout.write(`${lines.join("\n")}\n`);
