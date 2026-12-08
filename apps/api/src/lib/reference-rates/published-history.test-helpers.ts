import { panic, Result } from "better-result";
import nodePath from "node:path";

import {
  parseCnbRepoHistory,
  parseEcbSeriesCsv,
} from "@/api/lib/reference-rates/parse";
import { REFERENCE_RATE_SERIES } from "@/api/lib/reference-rates/series";
import type { ReferenceRateHistory } from "@/api/lib/reference-rates/store";

/** The publisher documents as served on 8 December 2026. */
export const PUBLISHED_FIXTURES = {
  "cz-cnb-repo": nodePath.join(
    import.meta.dir,
    "__fixtures__/cnb-repo-history-20261208.txt",
  ),
  "ecb-mro": nodePath.join(
    import.meta.dir,
    "__fixtures__/ecb-mro-20261208.csv",
  ),
} as const;

export const PUBLISHED_FETCHED_AT = "2026-12-08T10:14:30.000Z";
export const PUBLISHED_COVERED_THROUGH = "2026-12-08";

export const readPublishedFixture = async (
  series: keyof typeof PUBLISHED_FIXTURES,
): Promise<string> => await Bun.file(PUBLISHED_FIXTURES[series]).text();

/** Both series as a calculation reads them after the 8 December 2026 refresh. */
export const publishedHistories = async (): Promise<{
  "cz-cnb-repo": ReferenceRateHistory;
  "ecb-mro": ReferenceRateHistory;
}> => {
  const cnb = parseCnbRepoHistory(
    await readPublishedFixture("cz-cnb-repo"),
    REFERENCE_RATE_SERIES["cz-cnb-repo"],
  );
  const ecb = parseEcbSeriesCsv(
    await readPublishedFixture("ecb-mro"),
    REFERENCE_RATE_SERIES["ecb-mro"],
  );
  if (Result.isError(cnb) || Result.isError(ecb)) {
    return panic("The published fixtures parse");
  }
  return {
    "cz-cnb-repo": {
      seriesId: "cz-cnb-repo",
      sourceUrl: REFERENCE_RATE_SERIES["cz-cnb-repo"].sourceUrl,
      fetchedAt: PUBLISHED_FETCHED_AT,
      coveredThrough: PUBLISHED_COVERED_THROUGH,
      changes: cnb.value,
    },
    "ecb-mro": {
      seriesId: "ecb-mro",
      sourceUrl: REFERENCE_RATE_SERIES["ecb-mro"].sourceUrl,
      fetchedAt: PUBLISHED_FETCHED_AT,
      coveredThrough: PUBLISHED_COVERED_THROUGH,
      changes: ecb.value,
    },
  };
};
