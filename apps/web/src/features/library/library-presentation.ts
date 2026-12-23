import { panic } from "better-result";

import type {
  LibraryCitationStatus,
  LibraryParseStatus,
} from "@stll/api-contract/library";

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
  latestRevision: {
    id: string;
    parseStatus: LibraryParseStatus;
    citationStatus: LibraryCitationStatus;
  };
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
  latestRevision: { id, parseStatus, citationStatus },
}: PresentedEdition): LibraryStatusPresentation => {
  const isEarlierTextRead =
    activeRevisionId !== null && activeRevisionId !== id;
  switch (parseStatus) {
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
      return presentLinking(citationStatus);
    default:
      parseStatus satisfies never;
      return panic("Unhandled library parse status");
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

export const formatWorkKindLabel = (kind: string): string => {
  switch (kind) {
    case "commentary":
      return "Commentary";
    case "monograph":
      return "Monograph";
    case "textbook":
      return "Textbook";
    case "manual":
      return "Manual";
    default:
      return "Reference";
  }
};

export const formatMetadataSourceLabel = (source: string): string => {
  switch (source) {
    case "docx_properties":
      return "DOCX properties";
    case "epub_opf":
      return "EPUB metadata";
    case "front_matter":
      return "Front matter";
    case "pdf_info":
      return "PDF metadata";
    case "title_page":
      return "Title page";
    case "citation_scan":
      return "Citation scan";
    default:
      return "Filename";
  }
};

export const formatByteSize = (bytes: number): string => {
  if (bytes < 1024) {
    return `${String(bytes)} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};
