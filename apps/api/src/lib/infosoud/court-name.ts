import { readPrintedCourt } from "@stll/api-contract/court-identity";
import { resolveCourtCode, resolveCourtCodeAlias } from "@stll/infosoud";
import type { CourtMap } from "@stll/infosoud";

/**
 * The InfoSoud code of the one court a code or a printed name identifies, or
 * null.
 *
 * InfoSoud labels a court with its seat in the nominative ("Městský soud
 * Praha"), while the court's official name, which documents print, declines
 * it ("Městský soud v Praze"). Both spellings are read onto the court
 * directory and compared there. A court the directory does not list, such as
 * a closed one, is matched against InfoSoud's own label.
 */
export const resolveInfoSoudCourtCode = (
  court: string,
  courts: CourtMap,
): string | null => {
  const code = resolveCourtCodeAlias(court);
  if (Object.hasOwn(courts, code)) {
    return code;
  }

  const named = readPrintedCourt("CZE", court);
  if (named.type === "ambiguous") {
    return null;
  }
  if (named.type === "unknown") {
    return resolveCourtCode(court, courts, { match: "exact" });
  }

  const codes = new Set<string>();
  for (const [labelCode, label] of Object.entries(courts)) {
    const labelled = readPrintedCourt("CZE", label);
    if (labelled.type === "court" && labelled.court.id === named.court.id) {
      codes.add(resolveCourtCodeAlias(labelCode));
    }
  }
  const [only, ...others] = codes;
  return only === undefined || others.length > 0 ? null : only;
};
