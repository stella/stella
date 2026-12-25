// parser-output-unchanged: [case-law-citations] this module states the shape of a report; no citation is read from it.
// parser-output-unchanged: this module states the shape of a report and never touches a parsed text.
/**
 * What a court PDF's text goes without, by page and number only. The words
 * themselves are never part of a report: the page does not show them.
 */
export type CourtPdfPageReport = {
  /** 1-based. */
  page: number;
  /** Letters and digits the page draws nothing of. */
  absent: number;
  /** Letters and digits a person has to look at before the file is read. */
  unsure: number;
};

export type CourtPdfReport = {
  /** SHA-256 of the file. */
  file: string;
  pages: readonly CourtPdfPageReport[];
};

type CourtPdfObserver = (report: CourtPdfReport) => void;

let observer: CourtPdfObserver = () => undefined;

/** The host passes reports on to its own log. */
export const registerCourtPdfObserver = (next: CourtPdfObserver) => {
  observer = next;
};

export const reportCourtPdf = (report: CourtPdfReport) => {
  observer(report);
};
