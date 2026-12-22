import type { SourceAttribution } from "@stll/api-contract/source-attribution";

type FindokLicenceException = {
  readonly sourceDocumentId: string;
  readonly evidenceUrl: `https://findok.bmf.gv.at/${string}`;
  readonly publisherNotice: string;
};

// The ministry's download guidance makes CC BY 4.0 the default unless
// explicitly stated otherwise. Record only verified exceptions here. A
// reference to a licence inside a judgment says nothing about its reuse.
const FINDOK_LICENCE_RULE = {
  type: "default-unless-expressly-excepted",
  licence: "CC-BY-4.0",
  evidenceUrl:
    "https://findok.bmf.gv.at/findok/hilfe/EFSZ/BMF/FINDOK-INT-2/BENUTZERUNTERST-TZUNG/Dokumentendownload.html",
  checkedOn: "2026-12-19",
  exceptions: [],
} as const;

type FindokAttributionOptions = {
  sourceDocumentId: string;
  isListingOnly: boolean | undefined;
};

export const findokAttribution = (
  { sourceDocumentId, isListingOnly }: FindokAttributionOptions,
  exceptions: readonly FindokLicenceException[] = FINDOK_LICENCE_RULE.exceptions,
): SourceAttribution => {
  const exception = exceptions.find(
    (entry) => entry.sourceDocumentId === sourceDocumentId,
  );
  const credit = {
    publisher: "Bundesministerium für Finanzen, Findok",
    adaptation: isListingOnly
      ? ({ type: "unmodified" } as const)
      : ({ type: "adapted" } as const),
  };
  return exception === undefined
    ? { ...credit, licence: FINDOK_LICENCE_RULE.licence }
    : { ...credit, licence: null, exceptionNote: exception.publisherNotice };
};
