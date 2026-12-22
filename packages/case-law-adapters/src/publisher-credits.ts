// parser-output-unchanged: The Italian archive credit leaves the RIS and KIS credits unchanged.
import type { SourceAttribution } from "@stll/api-contract/source-attribution";
import { ADAPTER_MANIFESTS } from "@stll/case-law-ingestion-core/adapter-manifest";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";

const PUBLISHERS = {
  [ADAPTER_KEYS.IT_CONSTITUTIONAL]: {
    publisher: ADAPTER_MANIFESTS[ADAPTER_KEYS.IT_CONSTITUTIONAL].publisher,
    licence: "CC-BY-SA-3.0",
  },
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
