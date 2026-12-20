import type { SourceAttribution } from "@stll/api-contract/source-attribution";

const PUBLISHERS = {
  ris: { publisher: "RIS, Austrian Federal Chancellery", licence: "CC-BY-4.0" },
  kis: {
    publisher: "System Informacji Skarbowej EUREKA, Ministerstwo Finansów",
    licence: null,
  },
} as const satisfies Record<
  string,
  Pick<SourceAttribution, "publisher" | "licence">
>;

export const publisherCredit = (
  source: keyof typeof PUBLISHERS,
  adaptation: SourceAttribution["adaptation"],
): SourceAttribution => ({ ...PUBLISHERS[source], adaptation });
