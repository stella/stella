import { expect, test } from "bun:test";

import {
  servableSitemapShardFileFormats,
  SITEMAP_SHARD_FILE_FORMAT,
  SITEMAP_SHARD_LISTING_SOURCES,
  SITEMAP_SHARD_RENDER_SOURCE_SHA256,
  SITEMAP_SHARD_RENDER_SOURCES,
  sitemapShardFileFormat,
} from "@/api/lib/case-law/sitemap-shard-file";
import type {
  SitemapShardBuild,
  SitemapShardBuilds,
  SitemapShardEvidence,
} from "@/api/lib/case-law/sitemap-shard-file";

test("the stored format follows the recorded render code and fits its column", () => {
  expect(SITEMAP_SHARD_FILE_FORMAT).toBe(
    sitemapShardFileFormat(SITEMAP_SHARD_RENDER_SOURCE_SHA256),
  );
  // Recording another hash names another format, so no stored file of the
  // previous code is this build's.
  const other = `${SITEMAP_SHARD_RENDER_SOURCE_SHA256.slice(1)}0`;
  expect(sitemapShardFileFormat(other)).not.toBe(SITEMAP_SHARD_FILE_FORMAT);
  // case_law_sitemap_shard_files.body_format is varchar(32).
  for (const format of [
    SITEMAP_SHARD_FILE_FORMAT,
    sitemapShardFileFormat(other),
  ]) {
    expect(format).toMatch(/^gzip-json-[0-9a-f]{16}$/u);
    expect(format.length).toBeLessThanOrEqual(32);
  }
});

test("only the render itself may change without counting as another listing", () => {
  const listing: readonly string[] = SITEMAP_SHARD_LISTING_SOURCES;
  expect(
    SITEMAP_SHARD_RENDER_SOURCES.filter((path) => !listing.includes(path)),
  ).toEqual(["src/lib/case-law/sitemap-shard-render.ts"]);
});

const EVIDENCE = {
  listingSources: "listing",
  statements: "statements",
  answers: "answers",
  method: "method",
} as const satisfies SitemapShardEvidence;

const EARLIER = {
  renderSourceSha256: "earlier",
  evidence: EVIDENCE,
} as const satisfies SitemapShardBuild;

/** A build whose render sources changed after `predecessors` stored files. */
const buildsWith = (
  predecessors: readonly SitemapShardBuild[],
): SitemapShardBuilds => ({
  renderSourceSha256: "current",
  recorded: { renderSourceSha256: "current", evidence: { ...EVIDENCE } },
  predecessors,
});

const CURRENT_FORMAT = sitemapShardFileFormat("current");

test("an earlier build's format is servable only while all its evidence equals this build's", () => {
  expect(servableSitemapShardFileFormats(buildsWith([]))).toEqual([
    CURRENT_FORMAT,
  ]);
  expect(servableSitemapShardFileFormats(buildsWith([EARLIER]))).toEqual([
    CURRENT_FORMAT,
    sitemapShardFileFormat("earlier"),
  ]);
  const differing = {
    listingSources: { ...EVIDENCE, listingSources: "other" },
    statements: { ...EVIDENCE, statements: "other" },
    answers: { ...EVIDENCE, answers: "other" },
    method: { ...EVIDENCE, method: "other" },
  } satisfies Record<keyof SitemapShardEvidence, SitemapShardEvidence>;
  for (const [part, evidence] of Object.entries(differing)) {
    const unequal = { renderSourceSha256: `other-${part}`, evidence };
    expect(servableSitemapShardFileFormats(buildsWith([unequal]))).toEqual([
      CURRENT_FORMAT,
    ]);
    // Beside an equal one, it alone is left out.
    expect(
      servableSitemapShardFileFormats(buildsWith([unequal, EARLIER])),
    ).toEqual([CURRENT_FORMAT, sitemapShardFileFormat("earlier")]);
  }
});

test("a new source hash recorded without its evidence serves no earlier format", () => {
  expect(
    servableSitemapShardFileFormats({
      ...buildsWith([EARLIER]),
      renderSourceSha256: "newer",
    }),
  ).toEqual([sitemapShardFileFormat("newer")]);
});
