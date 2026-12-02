import { sanitizeHref } from "@stll/decision-reader/sanitize-href";

/** An amendment identifier is linked only when it names a usable destination. */
export const resolveAmendmentHref = (
  identifier: string,
  resolvedHref: string | null | undefined,
): string | undefined => {
  if (typeof resolvedHref === "string") {
    return sanitizeHref(resolvedHref);
  }

  // A publisher's relative path names its own site, never one of our routes.
  return URL.canParse(identifier) ? sanitizeHref(identifier) : undefined;
};
