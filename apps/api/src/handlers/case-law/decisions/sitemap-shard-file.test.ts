import { expect, test } from "bun:test";

import { createSha256 } from "@stll/sha256/bun";

import {
  SITEMAP_SHARD_FILE_FORMAT,
  SITEMAP_SHARD_RENDER_REVISION,
  SITEMAP_SHARD_RENDER_SOURCE_SHA256,
  SITEMAP_SHARD_RENDER_SOURCES,
} from "@/api/handlers/case-law/decisions/sitemap-shard-file";

const API_ROOT = new URL("../../../../", import.meta.url);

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

test("the code that renders a stored sitemap file is the code its revision recorded", async () => {
  const hash = await renderSourceHash();
  if (hash !== SITEMAP_SHARD_RENDER_SOURCE_SHA256) {
    throw new Error(
      `The code that decides a stored sitemap file's content changed (${SITEMAP_SHARD_RENDER_SOURCES.join(", ")}). ` +
        `Bump SITEMAP_SHARD_RENDER_REVISION to ${String(SITEMAP_SHARD_RENDER_REVISION + 1)} and record the new hash ` +
        `SITEMAP_SHARD_RENDER_SOURCE_SHA256 = "${hash}" in src/handlers/case-law/decisions/sitemap-shard-file.ts, ` +
        `so files rendered by the previous code are rendered again instead of served.`,
    );
  }
  expect(hash).toBe(SITEMAP_SHARD_RENDER_SOURCE_SHA256);
});

test("the stored format names the render revision and fits its column", () => {
  expect(SITEMAP_SHARD_FILE_FORMAT).toStartWith(
    `gzip-json-r${String(SITEMAP_SHARD_RENDER_REVISION)}-`,
  );
  // case_law_sitemap_shard_files.body_format is varchar(32).
  expect(SITEMAP_SHARD_FILE_FORMAT.length).toBeLessThanOrEqual(32);
});
