import { panic } from "better-result";

import type {
  RegistryHit,
  RegistryLookupData,
} from "@/components/templates/registry-autofill";
import type { LookupRegistryOption } from "@/components/templates/registry-options";
import { businessRegistryQueryOptions } from "@/components/templates/registry-queries";

type CompanyRecordQuery = {
  companyId: string;
  organizationId: string;
  registry: LookupRegistryOption["slug"];
};

/** One company's register record: the page, its breadcrumb and the panels
 *  read the same answer. */
export const companyRecordQueryOptions = ({
  companyId,
  organizationId,
  registry,
}: CompanyRecordQuery) =>
  businessRegistryQueryOptions({
    organizationId,
    registry,
    query: companyId,
    ...(registry === "orsr" ? { purpose: "commercial-register-extract" } : {}),
  });

/** The company the register answered with, or `null` for any other answer. */
export const companyRecordHit = (
  data: RegistryLookupData | undefined,
  companyId: string,
): RegistryHit | null => {
  switch (data?.type) {
    case "lookup":
      return data.hit;
    case "search":
      return data.hits.find(({ id }) => id === companyId) ?? null;
    case "name-search-not-found":
    case "name-search-unavailable":
    case undefined:
      return null;
    default:
      data satisfies never;
      return panic("Unhandled register answer");
  }
};
