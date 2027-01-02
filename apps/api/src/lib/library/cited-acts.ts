import { panic, Result } from "better-result";

import { mapWithConcurrency } from "@stll/concurrency";
import type { ProvisionAbsence } from "@stll/legal-ast/provision-preview";
import type { AdmittedProvisionJurisdiction } from "@stll/legal-atlas/provision-citation-profile";

/** What the public corpus can say of the provisions an act has. */
export type ActProvisions =
  | {
      type: "provisions";
      anchors: ReadonlySet<string>;
      /** What the act says of an anchor it does not print. */
      absenceOf: (anchor: string) => ProvisionAbsence["type"];
    }
  /** The corpus has no text of the act, so nothing can be confirmed. */
  | { type: "not_held" }
  /** The corpus has the act, but no wording that applied on the day. */
  | { type: "no_text_on_date" }
  /** The act's text is held, but its provisions cannot be told from it. */
  | { type: "unreadable" };

export type CitedAct = {
  /** The address the corpus stores the act under. */
  eli: string;
  jurisdiction: AdmittedProvisionJurisdiction;
  /** The day whose wording the citation means. */
  citedOn: string;
};

/** An error means the read may answer another time, so nothing is concluded. */
export type ActProvisionsReader = (
  act: CitedAct,
) => Promise<Result<ActProvisions, unknown>>;

/** The wordings that were read; asking for another one is a mistake. */
export type CitedActs = {
  provisionsOf: (act: Pick<CitedAct, "eli" | "citedOn">) => ActProvisions;
};

/** Whole acts are read and parsed, so few are held at once. */
const ACT_READ_CONCURRENCY = 3;

const wordingKey = ({ eli, citedOn }: Pick<CitedAct, "eli" | "citedOn">) =>
  `${eli}@${citedOn}`;

/** Every wording a provision is cited from, read once. */
export const readCitedActs = async (
  acts: readonly CitedAct[],
  readActProvisions: ActProvisionsReader,
): Promise<Result<CitedActs, unknown>> => {
  const wordings = new Map(acts.map((act) => [wordingKey(act), act]));
  const reads = await mapWithConcurrency({
    items: [...wordings],
    limit: ACT_READ_CONCURRENCY,
    operation: async ([key, act]) => ({
      key,
      read: await readActProvisions(act),
    }),
  });
  const provisions = new Map<string, ActProvisions>();
  for (const { key, read } of reads) {
    if (Result.isError(read)) {
      return read;
    }
    provisions.set(key, read.value);
  }
  return Result.ok({
    provisionsOf: (act) =>
      provisions.get(wordingKey(act)) ?? panic("A cited act was not read"),
  });
};
