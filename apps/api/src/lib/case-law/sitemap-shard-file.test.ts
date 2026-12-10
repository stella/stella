import { expect, test } from "bun:test";

import { createSha256 } from "@stll/sha256/bun";

import {
  SITEMAP_SHARD_FILE_FORMAT,
  SITEMAP_SHARD_RENDER_SOURCE_SHA256,
  SITEMAP_SHARD_RENDER_SOURCES,
  sitemapShardFileFormat,
} from "@/api/lib/case-law/sitemap-shard-file";

const API_ROOT = new URL("../../../", import.meta.url);

/** SHA-256 over each source's path and bytes, in the listed order. */
const renderSourceHash = async () => {
  const sources = await Promise.all(
    SITEMAP_SHARD_RENDER_SOURCES.map(async (path) => ({
      path,
      bytes: await Bun.file(new URL(path, API_ROOT)).bytes(),
    })),
  );
  const hasher = createSha256();
  for (const { path, bytes } of sources) {
    hasher.update(`${path}\0`);
    hasher.update(bytes);
    hasher.update("\0");
  }
  return hasher.digest("hex");
};

test("the code that renders a stored sitemap file is the code its hash recorded", async () => {
  const hash = await renderSourceHash();
  if (hash !== SITEMAP_SHARD_RENDER_SOURCE_SHA256) {
    throw new Error(
      `The code that decides a stored sitemap file's content changed (${SITEMAP_SHARD_RENDER_SOURCES.join(", ")}). ` +
        `Record the new hash SITEMAP_SHARD_RENDER_SOURCE_SHA256 = "${hash}" in src/lib/case-law/sitemap-shard-file.ts; ` +
        `the stored format follows it, so files rendered by the previous code are rendered again instead of served.`,
    );
  }
  expect(hash).toBe(SITEMAP_SHARD_RENDER_SOURCE_SHA256);
});

test("the stored format follows the recorded render code and fits its column", () => {
  expect(SITEMAP_SHARD_FILE_FORMAT).toBe(
    sitemapShardFileFormat(SITEMAP_SHARD_RENDER_SOURCE_SHA256),
  );
  // Recording another hash names another format, so no stored file of the
  // previous code is fresh.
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
