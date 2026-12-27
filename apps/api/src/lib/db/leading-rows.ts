import type { CappedReadResult } from "@/api/lib/db/read-bounded";

/**
 * The rows a capped read shows, whether or not more exist. Kept out of
 * `read-bounded.ts`, whose bytes are part of the stored sitemap files' format
 * (`SITEMAP_SHARD_LISTING_SOURCES`).
 */
export const leadingRows = <TRow>(read: CappedReadResult<TRow>): TRow[] =>
  read.type === "complete" ? read.rows : read.shown;
