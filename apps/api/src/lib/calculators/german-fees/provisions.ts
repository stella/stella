import type {
  CalculatorProvision,
  CalculatorProvisionRole,
} from "@/api/lib/calculators/contract";

/** Each act by the gazette page of its current promulgation. */
const ACTS = {
  RVG: { collection: "BGBl. I", year: "2022", number: "610" },
  GKG: { collection: "BGBl. I", year: "2014", number: "154" },
  UStG: { collection: "BGBl. I", year: "2005", number: "386" },
} as const;

export type ProvisionReference = {
  act: keyof typeof ACTS;
  /** `§ 13 Abs. 1`, or an entry of the act's fee list: `Nr. 3100 VV`. */
  section: string;
  role: CalculatorProvisionRole;
};

/** The provisions an answer applied, each once per day it applied on. */
export const createCitations = () => {
  const cited = new Map<string, CalculatorProvision>();
  return {
    cite: ({ act, section, role }: ProvisionReference, appliedOn: string) => {
      const citation = `${section} ${act}`;
      cited.set(`${citation}@${appliedOn}`, {
        country: "DEU",
        act: ACTS[act],
        section,
        citation,
        role,
        appliedOn,
      });
    },
    all: (): readonly CalculatorProvision[] => [...cited.values()],
  };
};
