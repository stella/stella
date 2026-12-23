import type { CitableStatute } from "./citation-source";

type NationalStatuteInput = Pick<CitableStatute, "eli" | "title"> & {
  /** The provision a quotation sits in; null outside any provision. */
  provision: string | null;
  /** The day the consolidation quoted came into force, ISO 8601. */
  versionValidFrom: string | null;
};

/**
 * A citation of a statute passage, from the pieces the document states about
 * itself. Statute citation styles differ by jurisdiction far more than the
 * corpus knows about, so this composes the identifiers themselves rather than
 * a jurisdiction's connective words, and dates the consolidation in ISO-8601
 * so "as at" is unambiguous in every locale.
 */
export const formatNationalStatute = ({
  eli,
  provision,
  title,
  versionValidFrom,
}: NationalStatuteInput): string => {
  const identity = [provision, title, eli]
    .map((part) => part?.trim() ?? "")
    .filter((part) => part !== "")
    .join(", ");

  return versionValidFrom === null || versionValidFrom.trim() === ""
    ? identity
    : `${identity} (${versionValidFrom})`;
};
