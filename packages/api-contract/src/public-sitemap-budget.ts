import { DAY_IN_MS } from "@stll/time";

const HOUR_IN_MS = DAY_IN_MS / 24;

/**
 * What one public sitemap file may take and how old it may be, shared by the
 * web server that serves the file and the API that reads its rows, so neither
 * side's bound can drift past the other's.
 */

/** How long the web server waits for one sitemap file's rows. */
export const SITEMAP_FILE_FETCH_TIMEOUT_MS = 10_000;

/**
 * What serving one sitemap file may take at most, cold caches included: a
 * third of the wait above, so a slow file is still served and never cut off.
 */
export const SITEMAP_FILE_SERVE_TARGET_MS = 3000;

/**
 * How long a shared cache may answer with a sitemap file: as fresh, then as
 * stale while it fetches a new copy or while the origin fails. The two stale
 * allowances run from the same moment, so they overlap and do not add up.
 */
export const SITEMAP_SHARED_FRESH_MS = 6 * HOUR_IN_MS;
export const SITEMAP_SHARED_STALE_MS = DAY_IN_MS;

/** How often the scheduler rewrites the statute sitemap shards. */
export const STATUTE_SITEMAP_REFRESH_INTERVAL_MS = HOUR_IN_MS;

/**
 * How old a statute shard's stored body may be and still be served: one missed
 * refresh (two intervals), and half an interval for the next one to start and
 * finish. An older body is not served; the shard is read live.
 */
export const STATUTE_SITEMAP_BODY_MAX_AGE_MS =
  2.5 * STATUTE_SITEMAP_REFRESH_INTERVAL_MS;

/**
 * The stale allowance of a statute shard's file: the general one less what its
 * body may already have aged. An entry that left the corpus is therefore gone
 * from a shared cache no later than from any file read live:
 *
 *   body 2.5 h + fresh 6 h + stale 21.5 h = fresh 6 h + stale 24 h = 30 h
 */
export const STATUTE_SITEMAP_SHARED_STALE_MS =
  SITEMAP_SHARED_STALE_MS - STATUTE_SITEMAP_BODY_MAX_AGE_MS;
