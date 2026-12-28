import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import {
  LIBRARY_PUBLICATION_YEAR_MAX,
  LIBRARY_PUBLICATION_YEAR_MIN,
} from "@stll/api-contract/library";

type EnteredYear =
  { type: "unknown" } | { type: "year"; year: number } | { type: "invalid" };

/** The year of publication as typed into its field. */
export const readPublicationYear = (entered: string): EnteredYear => {
  const text = entered.trim();
  if (text === "") {
    return { type: "unknown" };
  }
  const year = /^\d{4}$/u.test(text)
    ? parseIntegerToken(text, {
        sign: "unsigned",
        min: LIBRARY_PUBLICATION_YEAR_MIN,
        max: LIBRARY_PUBLICATION_YEAR_MAX,
      }).unwrapOr(null)
    : null;
  return year === null ? { type: "invalid" } : { type: "year", year };
};
