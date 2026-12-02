import type { AresTradeLicence } from "@stll/business-registries/ares";

const ACTIVE_TRADE_LICENCE = "active" satisfies AresTradeLicence["status"];

export const activeAresLicenceSubjects = (
  licences: readonly AresTradeLicence[],
): string[] => [
  ...new Set(
    licences.flatMap(({ status, subject }) =>
      status === ACTIVE_TRADE_LICENCE && subject ? [subject] : [],
    ),
  ),
];
