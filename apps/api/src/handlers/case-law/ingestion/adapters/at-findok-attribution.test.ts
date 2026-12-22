import { expect, it } from "bun:test";

import { findokAttribution } from "./at-findok-attribution";

const exception = {
  sourceDocumentId: "2f773a83-06e0-4b1f-adb4-7af9f959eb3b",
  evidenceUrl: "https://findok.bmf.gv.at/findok/iwg/183/183954/183954.1.pdf",
  publisherNotice: "Abweichende Nutzungsbedingungen",
} as const;

it.each([true, false])(
  "applies a verified notice to its document alone (listing only: %s)",
  (isListingOnly) => {
    const target = {
      sourceDocumentId: exception.sourceDocumentId,
      isListingOnly,
    };
    const credit = {
      publisher: "Bundesministerium für Finanzen, Findok",
      adaptation: isListingOnly
        ? ({ type: "unmodified" } as const)
        : ({ type: "adapted" } as const),
    };
    expect(findokAttribution(target)).toEqual({
      ...credit,
      licence: "CC-BY-4.0",
    });
    expect(findokAttribution(target, [exception])).toEqual({
      ...credit,
      licence: null,
      exceptionNote: exception.publisherNotice,
    });
    expect(
      findokAttribution(
        {
          sourceDocumentId: "2f773a83-06e0-4b1f-adb4-7af9f959eb3c",
          isListingOnly,
        },
        [exception],
      ),
    ).toEqual({ ...credit, licence: "CC-BY-4.0" });
  },
);
