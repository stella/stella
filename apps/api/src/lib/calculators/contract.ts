/**
 * The shape every statutory calculator answers in. A calculator is a pure
 * function of its input and of official data read before it runs (a rate
 * series, a fee schedule); it never guesses a value the law or the data does
 * not give. Late-payment interest is the first; court fees and the attorney
 * tariff follow the same envelope:
 *
 * - `provisions`: every provision the answer applied, with the day whose
 *   consolidation was applied, so the reader opens the wording that governed;
 * - `sources`: the official data read, with its publisher and fetch time;
 * - `assumptions`: the facts the answer takes as given (closed codes), so a
 *   person can see what to check before relying on it;
 * - a refusal instead of an answer when the law or the data does not decide
 *   the case, naming what to do next.
 */

export const CALCULATOR_IDS = ["late-payment-interest"] as const;

export type CalculatorId = (typeof CALCULATOR_IDS)[number];

/** Countries whose statutes the calculators cite, as the law reader keys them. */
export type CalculatorCountry = "CZE" | "SVK";

/** What a provision did in the answer. */
export const CALCULATOR_PROVISION_ROLES = [
  "entitlement",
  "rate",
  "payment-allocation",
  "transitional",
] as const;

export type CalculatorProvisionRole =
  (typeof CALCULATOR_PROVISION_ROLES)[number];

/**
 * One applied provision. The act is named by its gazette identity, which the
 * law reader resolves to the consolidation in force on `appliedOn`.
 */
export type CalculatorProvision = {
  country: CalculatorCountry;
  act: { collection: string; year: string; number: string };
  /** The section as cited: `§ 2`, `§ 1932 odst. 1`, `§ 1 ods. 2`. */
  section: string;
  /** The full citation in the statute's own language. */
  citation: string;
  role: CalculatorProvisionRole;
  /** The day whose consolidation governs (ISO date). */
  appliedOn: string;
};

/** Official data a calculation read, as stored when it was fetched. */
export type CalculatorSource = {
  id: string;
  publisher: string;
  name: string;
  sourceUrl: string;
  /** When the publisher last confirmed the data (ISO instant). */
  fetchedAt: string;
  /** The last day the stored data is known complete for (ISO date). */
  coveredThrough: string;
};

export type CalculatorIssue = {
  /** The input path the issue is about: `payments[2].amount`. */
  path: string;
  code: string;
  message: string;
};
