/**
 * The recorded publisher pages adapter tests replay
 * (`handlers/case-law/ingestion/adapters/__fixtures__/*-page.json.gz`) and
 * when they count as due for re-recording.
 *
 * Age is a fact about the calendar, not about a change, so no pull request
 * checks it: the nightly run reports fixtures past `PAGE_FIXTURE_MAX_AGE_DAYS`
 * (`scripts/case-law-fixture-freshness.ts`), and they are re-recorded with
 * `update-adapter-fixtures.ts`.
 */

import { panic } from "better-result";
import { Glob } from "bun";
import { fileURLToPath } from "node:url";

import type { RawIngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";
import { sha256Hex } from "@stll/sha256/bun";
import { DAY_IN_MS } from "@stll/time";

import { decodeGzipJson } from "@/api/lib/gzip-json";
import {
  parseProvenance,
  provenancePathOf,
} from "@/api/tests/fixture-provenance";

const FIXTURES_DIR = new URL(
  "../../handlers/case-law/ingestion/adapters/__fixtures__/",
  import.meta.url,
);

export const PAGE_FIXTURE_MAX_AGE_DAYS = 90;
export const PAGE_FIXTURE_WARNING_AGE_DAYS = PAGE_FIXTURE_MAX_AGE_DAYS - 14;

// Parser regressions rely on specific decisions and even their order in the
// original pages. Refresh only the independent publisher sample.
export const currentPageFilename = (adapter: string) =>
  `current/${adapter}-page.json.gz`;

type PageFixtureRecord = {
  adapter: string;
  recordedAt: string;
  page: {
    decisions: RawIngestionResult[];
    sourceUrl?: string;
    nextCursor: string | null;
  };
};

type PageFixture = { filename: string; data: PageFixtureRecord };

/** Every recorded page fixture. */
export const loadPageFixtures = async (): Promise<PageFixture[]> => {
  const results: PageFixture[] = [];
  const glob = new Glob("**/*-page.json.gz");
  for await (const filename of glob.scan(fileURLToPath(FIXTURES_DIR))) {
    const path = new URL(filename, FIXTURES_DIR);
    const bytes = await Bun.file(path).bytes();
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- committed fixture JSON; validate-fixtures.test.ts validates its shape
    const data = decodeGzipJson(bytes) as PageFixtureRecord;
    if (data.page.decisions.length === 0) {
      panic(`Empty publisher recording: ${filename}`);
    }
    const current = filename === currentPageFilename(data.adapter);
    if (!current && filename !== `${data.adapter}-page.json.gz`) {
      panic(`Unexpected adapter recording path: ${filename}`);
    }
    const provenance = parseProvenance(
      await Bun.file(new URL(provenancePathOf(filename), FIXTURES_DIR)).text(),
    );
    if (
      provenance?.capture !== "recorded" ||
      provenance.capturedAt !== data.recordedAt ||
      provenance.sha256 !== sha256Hex(bytes) ||
      (current && provenance.sourceUrl !== data.page.sourceUrl)
    ) {
      panic(`Recording does not match publisher provenance: ${filename}`);
    }
    results.push({ filename, data });
  }
  if (results.length === 0) {
    panic("No recorded publisher pages found");
  }
  return results.toSorted((left, right) =>
    left.filename < right.filename ? -1 : 1,
  );
};

/** Whole days since capture. Invalid and future timestamps always fail. */
export const pageFixtureAlerts = (
  fixtures: readonly PageFixture[],
  now: Date,
): {
  filename: string;
  adapter: string;
  ageDays: number;
  level: "warning" | "error";
}[] => {
  const paths = new Set(fixtures.map(({ filename }) => filename));
  // An original page remains due until the same adapter has its own refresh.
  return fixtures
    .filter(
      ({ filename, data }) =>
        filename === currentPageFilename(data.adapter) ||
        !paths.has(currentPageFilename(data.adapter)),
    )
    .map(({ filename, data }) => ({
      filename,
      adapter: data.adapter,
      ageDays: Math.floor(
        (now.getTime() - new Date(data.recordedAt).getTime()) / DAY_IN_MS,
      ),
    }))
    .filter(
      ({ ageDays }) =>
        !(ageDays >= 0 && ageDays < PAGE_FIXTURE_WARNING_AGE_DAYS),
    )
    .map((entry) => ({
      ...entry,
      level:
        entry.ageDays >= PAGE_FIXTURE_WARNING_AGE_DAYS &&
        entry.ageDays < PAGE_FIXTURE_MAX_AGE_DAYS
          ? ("warning" as const)
          : ("error" as const),
    }))
    .toSorted(
      (left, right) =>
        (Number.isNaN(right.ageDays) ? Infinity : right.ageDays) -
        (Number.isNaN(left.ageDays) ? Infinity : left.ageDays),
    );
};
