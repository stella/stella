import type { AresTradeLicence } from "@stll/business-registries/ares";

const ACTIVE_TRADE_LICENCE = "active" satisfies AresTradeLicence["status"];
// Register vocabulary, like the subjects it stands in for in Czech output.
const UNSTATED_LICENCE_SUBJECT = "předmět podnikání neuveden";

/**
 * Distinct subjects of the active licences. `null` stands for active licences
 * without a stated subject, so a subject-less licence never reads as none.
 */
export const activeAresLicenceSubjects = (
  licences: readonly AresTradeLicence[],
): (string | null)[] => [
  ...new Set(
    licences.flatMap(({ status, subject }) =>
      status === ACTIVE_TRADE_LICENCE ? [subject || null] : [],
    ),
  ),
];

export const activeAresLicencesText = (
  licences: readonly AresTradeLicence[],
): string | null =>
  activeAresLicenceSubjects(licences)
    .map((subject) => subject ?? UNSTATED_LICENCE_SUBJECT)
    .join("; ") || null;
