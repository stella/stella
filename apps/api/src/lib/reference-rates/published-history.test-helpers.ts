import { panic, Result } from "better-result";
import nodePath from "node:path";

import {
  parseBundesbankBaseRate,
  parseCnbRepoHistory,
  parseEcbSeriesCsv,
} from "@/api/lib/reference-rates/parse";
import { REFERENCE_RATE_SERIES } from "@/api/lib/reference-rates/series";
import type { ReferenceRateHistory } from "@/api/lib/reference-rates/store";

/**
 * The publisher documents as served on 8 December 2026; the Bundesbank page,
 * cut to its article body, as served on 27 December 2026.
 */
export const PUBLISHED_FIXTURES = {
  "cz-cnb-repo": nodePath.join(
    import.meta.dir,
    "__fixtures__/cnb-repo-history-20261208.txt",
  ),
  "ecb-mro": nodePath.join(
    import.meta.dir,
    "__fixtures__/ecb-mro-20261208.csv",
  ),
  "de-bundesbank-base": nodePath.join(
    import.meta.dir,
    "__fixtures__/bundesbank-base-rate-20261227.html",
  ),
} as const;

export const PUBLISHED_FETCHED_AT = "2026-12-08T10:14:30.000Z";
export const PUBLISHED_COVERED_THROUGH = "2026-12-08";

export const readPublishedFixture = async (
  series: keyof typeof PUBLISHED_FIXTURES,
): Promise<string> => await Bun.file(PUBLISHED_FIXTURES[series]).text();

/** Every series as a calculation reads it after its fixture was fetched. */
export const publishedHistories = async (): Promise<{
  "cz-cnb-repo": ReferenceRateHistory;
  "ecb-mro": ReferenceRateHistory;
  "de-bundesbank-base": ReferenceRateHistory;
}> => {
  const cnb = parseCnbRepoHistory(
    await readPublishedFixture("cz-cnb-repo"),
    REFERENCE_RATE_SERIES["cz-cnb-repo"],
  );
  const ecb = parseEcbSeriesCsv(
    await readPublishedFixture("ecb-mro"),
    REFERENCE_RATE_SERIES["ecb-mro"],
  );
  const bundesbank = parseBundesbankBaseRate(
    await readPublishedFixture("de-bundesbank-base"),
    REFERENCE_RATE_SERIES["de-bundesbank-base"],
  );
  if (
    Result.isError(cnb) ||
    Result.isError(ecb) ||
    Result.isError(bundesbank)
  ) {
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
    "de-bundesbank-base": {
      seriesId: "de-bundesbank-base",
      sourceUrl: REFERENCE_RATE_SERIES["de-bundesbank-base"].sourceUrl,
      fetchedAt: "2026-12-27T07:28:00.000Z",
      coveredThrough: "2026-12-27",
      changes: bundesbank.value,
    },
  };
};
