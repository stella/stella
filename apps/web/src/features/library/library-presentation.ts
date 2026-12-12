export type LibraryStatusPresentation = {
  markStatus: "pending" | "running" | "done" | "failed";
  label: string;
  showInList: boolean;
};

/**
 * Collapse internal parse + citation statuses into one human-readable state.
 * Ready books show nothing in the catalogue list to keep the workspace calm.
 */
export const presentLibraryRevisionStatus = ({
  parseStatus,
  citationStatus,
}: {
  parseStatus: string;
  citationStatus: string;
}): LibraryStatusPresentation => {
  if (parseStatus === "failed") {
    return {
      markStatus: "failed",
      label: "Import failed",
      showInList: true,
    };
  }
  if (parseStatus === "incomplete") {
    return {
      markStatus: "failed",
      label: "Partially extracted",
      showInList: true,
    };
  }
  if (parseStatus === "queued") {
    return {
      markStatus: "pending",
      label: "Queued for reading",
      showInList: true,
    };
  }
  if (parseStatus === "processing") {
    return {
      markStatus: "running",
      label: "Reading & indexing…",
      showInList: true,
    };
  }
  if (citationStatus === "pending" || citationStatus === "processing") {
    return {
      markStatus: "running",
      label: "Linking citations…",
      showInList: true,
    };
  }
  if (citationStatus === "failed") {
    return {
      markStatus: "failed",
      label: "Citation linking failed",
      showInList: true,
    };
  }
  return {
    markStatus: "done",
    label: "Ready",
    showInList: false,
  };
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

export const workKindSpineClass = (kind: string): string => {
  switch (kind) {
    case "commentary":
      return "bg-primary/70";
    case "monograph":
      return "bg-option-sky";
    case "textbook":
      return "bg-option-violet";
    case "manual":
      return "bg-option-green";
    default:
      return "bg-border";
  }
};

export const formatMetadataSourceLabel = (source: string): string => {
  switch (source) {
    case "docx_properties":
      return "DOCX properties";
    case "epub_opf":
      return "EPUB metadata";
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
