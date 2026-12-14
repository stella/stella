import { statuteSitemapSnapshotSql } from "@/api/lib/legal-search/statute-sitemap-shard-sql";

import { LEGISLATION_SITEMAP_SHARDS } from "../corpus-seed";
import type { CorpusStatementMeasurement } from "../measurement-definition";
import { QUERY_PERF_OWNER_DEADLINES } from "../owner-deadlines";

const measureLegislationSitemapSnapshot = () =>
  ({
    budgetId: "statement.legislation.sitemapSnapshot",
    build: () => statuteSitemapSnapshotSql,
    expectedRows: LEGISLATION_SITEMAP_SHARDS,
    ownerDeadlineMs:
      QUERY_PERF_OWNER_DEADLINES["statement.legislation.sitemapSnapshot"],
  }) as const satisfies CorpusStatementMeasurement;

export default measureLegislationSitemapSnapshot;
