import { Result } from "better-result";
import { Temporal } from "temporal-polyfill/full";

import type { RegistryClientOptions } from "../shared/http.js";
import { type BodaccNotice, lookupRegistrationChanges } from "./client.js";

const SOURCE_URL = "https://www.bodacc.fr/";
// The open dataset starts with the 2008 editions.
const PUBLICATION_START = "2008-01-01";

export type RegistrationChangesSection = {
  sourceUrl: string;
  observedAt: string;
  coverageFrom: string;
} & (
  | { status: "ok"; totalCount: number; notices: BodaccNotice[] }
  | { status: "no-covered-notices" | "unavailable" }
);

export const readRegistrationChanges = async (
  siren: string,
  options: RegistryClientOptions,
): Promise<RegistrationChangesSection> => {
  const source = {
    sourceUrl: SOURCE_URL,
    observedAt: Temporal.Now.instant().toString(),
    coverageFrom: PUBLICATION_START,
  };
  const changes = await lookupRegistrationChanges(siren, options);
  if (Result.isError(changes)) {
    return { ...source, status: "unavailable" };
  }
  return changes.value.notices.length === 0
    ? { ...source, status: "no-covered-notices" }
    : { ...source, status: "ok", ...changes.value };
};
