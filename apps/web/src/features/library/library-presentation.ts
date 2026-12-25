import { panic } from "better-result";

import { normalizeCountry } from "@stll/agent-input/country";
import type {
  LibraryCitationStatus,
  LibraryEditionReading,
  LibraryWorkKind,
} from "@stll/api-contract/library";

import type { useFormatter } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";
import { caseLawCountryName } from "@/lib/case-law-route";

type LibraryStatusPresentation = {
  markStatus: "pending" | "running" | "done" | "failed";
  /** The message that names the state; null for a book that needs no word. */
  label: LibraryStatusLabel | null;
};

type LibraryStatusLabel =
  | "internalLibrary.statusLinkingFailed"
  | "internalLibrary.statusLinkingLaw"
  | "internalLibrary.statusNotRead"
  | "internalLibrary.statusPartlyRead"
  | "internalLibrary.statusReadAgainFailed"
  | "internalLibrary.statusReading"
  | "internalLibrary.statusWaiting";

type PresentedEdition = {
  /** The revision people read, which a later one may have failed to replace. */
  activeRevisionId: string | null;
  /** Where the reading of its files stands, of the newest revision. */
  reading: LibraryEditionReading;
};

const presentLinking = (
  citationStatus: LibraryCitationStatus,
): LibraryStatusPresentation => {
  switch (citationStatus) {
    case "pending":
    case "processing":
      return {
        markStatus: "running",
        label: "internalLibrary.statusLinkingLaw",
      };
    case "failed":
      return {
        markStatus: "failed",
        label: "internalLibrary.statusLinkingFailed",
      };
    case "ready":
      return { markStatus: "done", label: null };
    default:
      citationStatus satisfies never;
      return panic("Unhandled library citation status");
  }
};

/**
 * Collapses reading and linking into the one state a person is told. A book
 * that is ready says nothing, to keep the list calm.
 */
export const presentLibraryEditionStatus = ({
  activeRevisionId,
  reading,
}: PresentedEdition): LibraryStatusPresentation => {
  // Only a finished reading is what people read, so a reading that did not
  // finish leaves the earlier one in place.
  const isEarlierTextRead = activeRevisionId !== null;
  switch (reading.status) {
    case "queued":
      return { markStatus: "pending", label: "internalLibrary.statusWaiting" };
    case "processing":
      return { markStatus: "running", label: "internalLibrary.statusReading" };
    case "failed":
      return {
        markStatus: "failed",
        label: isEarlierTextRead
          ? "internalLibrary.statusReadAgainFailed"
          : "internalLibrary.statusNotRead",
      };
    case "incomplete":
      return {
        markStatus: "failed",
        label: isEarlierTextRead
          ? "internalLibrary.statusReadAgainFailed"
          : "internalLibrary.statusPartlyRead",
      };
    case "ready":
      return presentLinking(reading.citationStatus);
    default:
      reading satisfies never;
      return panic("Unhandled library reading status");
  }
};

const CZ_SK_ELI_PATTERN = /eli\/(cz|sk)\/sb\/(\d{4})\/(\d+[a-z]?)/iu;

/**
 * Format a statute ELI into a human-recognizable legal citation chip
 * (e.g. `eli/cz/sb/2012/89` -> `89/2012 Sb.`), keeping raw ELIs in details.
 */
export const formatStatuteEliChip = (
  eli: string | null | undefined,
): string | null => {
  if (!eli) {
    return null;
  }
  const match = CZ_SK_ELI_PATTERN.exec(eli);
  if (match) {
    const country = match[1]?.toLowerCase();
    const year = match[2];
    const num = match[3];
    if (year && num) {
      return country === "sk" ? `${num}/${year} Z. z.` : `${num}/${year} Sb.`;
    }
  }
  return eli.replace(/^https?:\/\/[^/]+\//iu, "");
};

/**
 * A book's jurisdiction as a reader names it. It is entered by hand, so it can
 * be any country, not only one with case law here; a value that names none stays
 * as entered.
 */
export const libraryJurisdictionName = (
  format: ReturnType<typeof useFormatter>,
  jurisdiction: string,
): string => {
  const country = normalizeCountry(jurisdiction);
  if (!country.ok) {
    return jurisdiction;
  }
  const { alpha2, alpha3 } = country.value;
  return alpha2 === null
    ? caseLawCountryName(format, alpha3)
    : format.displayName(alpha2, { type: "region" });
};

/** One wording for each kind of book, wherever the Library names it. */
export const WORK_KIND_LABELS = {
  commentary: "internalLibrary.backlinkMatchCommentary",
  manual: "internalLibrary.kindManual",
  monograph: "internalLibrary.kindMonograph",
  other: "internalLibrary.kindOther",
  textbook: "internalLibrary.kindTextbook",
} as const satisfies Record<LibraryWorkKind, TranslationKey>;

/** Where the import read a book's details, in the words of its badge. */
export const METADATA_SOURCE_LABELS = {
  citation_scan: "internalLibrary.metadataFromCitations",
  docx_properties: "internalLibrary.metadataFromDocxProperties",
  epub_opf: "internalLibrary.metadataFromEpub",
  filename: "internalLibrary.metadataFromFilename",
  front_matter: "internalLibrary.metadataFromFileHeader",
  pdf_info: "internalLibrary.metadataFromPdfProperties",
  title_page: "internalLibrary.metadataFromTitlePage",
} as const satisfies Record<string, TranslationKey>;

/** The import's answer is assigned to it, so a source without words fails. */
export type LibraryMetadataSource = keyof typeof METADATA_SOURCE_LABELS;

/** What the import found odd about the files; the API's own text is English. */
export type LibraryImportWarning =
  | { kind: "duplicate_file"; existingWorkTitle: string }
  | { kind: "duplicate_number"; number: number }
  | { kind: "missing_number"; number: number };

export const formatByteSize = (bytes: number): string => {
  if (bytes < 1024) {
    return `${String(bytes)} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};
