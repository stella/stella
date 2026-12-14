import type * as v from "valibot";

import type { wordingCheckSchema } from "@stll/api-contract/legal-resolve";
import type { StatuteVersionWindow } from "@stll/api-contract/statute-version";
import { versionCoversDate } from "@stll/api-contract/statute-version";

/**
 * The label the API gives a served wording, from the fixture's own window and
 * the date the read tested; null for a read that tests none (a document id,
 * the version list).
 */
export const fixtureWordingCheck = (
  version: StatuteVersionWindow,
  asOf: string | null,
): v.InferOutput<typeof wordingCheckSchema> => {
  if (version.expressionKind === "promulgated") {
    return "original_wording";
  }
  if (version.windowDisposition !== "effective") {
    return "historical_record";
  }
  return asOf !== null &&
    version.versionValidFrom !== null &&
    versionCoversDate(version, asOf)
    ? "dated_wording"
    : "date_unchecked";
};

/** The same wording as a slug read answers it: tested on `asOf`. */
export const wordingReadOn = <TVersion extends StatuteVersionWindow>(
  version: TVersion,
  asOf: string,
) => ({ ...version, wordingCheck: fixtureWordingCheck(version, asOf) });
