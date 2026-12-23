import type { RegistryClientOptions } from "../shared/http.js";
import { lookupRegistrationChanges, type BodaccNotice } from "./client.js";
import { BodaccAPIError, BodaccRequestError } from "./errors.js";

const SOURCE_URL = "https://www.bodacc.fr/";

export type RegistrationChangesSection = {
  sourceUrl: string;
  observedAt: string;
} & (
  | { status: "ok"; totalCount: number; notices: BodaccNotice[] }
  | { status: "not-registered" | "unavailable" }
);

export const readRegistrationChanges = async (
  siren: string,
  options: RegistryClientOptions,
): Promise<RegistrationChangesSection> => {
  const source = {
    sourceUrl: SOURCE_URL,
    observedAt: new Date().toISOString(),
  };
  try {
    const changes = await lookupRegistrationChanges(siren, options);
    return changes.notices.length === 0
      ? { ...source, status: "not-registered" }
      : { ...source, status: "ok", ...changes };
  } catch (error) {
    if (
      error instanceof BodaccAPIError ||
      error instanceof BodaccRequestError
    ) {
      return { ...source, status: "unavailable" };
    }
    throw error;
  }
};
