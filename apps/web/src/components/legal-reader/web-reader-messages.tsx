import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import type { ReaderMessages } from "@stll/decision-reader/reader-adapters";
import { BidiText } from "@stll/ui/bidi-text";

import { useFormatter } from "@/i18n/formatting-context";
import { formatValidityDate } from "@/lib/statutes/statute-format";

export const useWebReaderMessages = (): ReaderMessages => {
  const t = useTranslations();
  const format = useFormatter();
  return {
    "statutes.diffRemoved": t("statutes.diffRemoved"),
    "statutes.diffInserted": t("statutes.diffInserted"),
    "common.copyLink": t("common.copyLink"),
    "common.copied": t("common.copied"),
    "common.back": t("common.back"),
    "caseLaw.viewer.legalSentence": t("caseLaw.viewer.legalSentence"),
    "caseLaw.viewer.abstract": t("caseLaw.viewer.abstract"),
    "folio.comment": t("folio.comment"),
    "legalReader.annotations.highlight": t("legalReader.annotations.highlight"),
    "caseLaw.reader.headMatter": t("caseLaw.reader.headMatter"),
    "caseLaw.reader.imagePlaceholder": t("caseLaw.reader.imagePlaceholder"),
    "caseLaw.reader.otherEdition": t("caseLaw.reader.otherEdition"),
    "caseLaw.reader.searchAdaptation": t("caseLaw.reader.searchAdaptation"),
    "caseLaw.notesFilter.ai": t("caseLaw.notesFilter.ai"),
    "caseLaw.viewer.aiWordsTitle": t("caseLaw.viewer.aiWordsTitle"),
    "caseLaw.viewer.aiWordsDetail": t("caseLaw.viewer.aiWordsDetail"),
    "caseLaw.viewer.courtWordsNotPart": t("caseLaw.viewer.courtWordsNotPart"),
    "caseLaw.viewer.courtWordsTitle": t("caseLaw.viewer.courtWordsTitle"),
    "aiDisclosure.title": t("aiDisclosure.title"),
    "statutes.wordingVersionUnknown": t("statutes.wordingVersionUnknown"),
    "common.openInSidePanel": t("common.openInSidePanel"),
    "common.openInStella": t("common.openInStella"),
    "inspector.external.openOriginal": t("inspector.external.openOriginal"),
    "caseLaw.citation.notInStella": t("caseLaw.citation.notInStella"),
    "statutes.provisionTextUnavailable": t("statutes.provisionTextUnavailable"),
    "statutes.textGap.picture": t("statutes.textGap.picture"),
    "statutes.textGap.table": t("statutes.textGap.table"),
    "statutes.textGap.formula": t("statutes.textGap.formula"),
    "statutes.textGap.characters": t("statutes.textGap.characters"),
    "statutes.textGap.unclearBoundary": t("statutes.textGap.unclearBoundary"),
    "statutes.textGap.separateFile": t("statutes.textGap.separateFile"),
    "statutes.textGap.leftOut": t("statutes.textGap.leftOut"),
    "statutes.textGap.amendsOtherAct": t("statutes.textGap.amendsOtherAct"),
    "statutes.textGap.printedElsewhere": t("statutes.textGap.printedElsewhere"),
    "statutes.textGap.noteOnly": t("statutes.textGap.noteOnly"),
    "statutes.textGap.nothingPrinted": t("statutes.textGap.nothingPrinted"),
    "statutes.textGap.titlePageOnly": t("statutes.textGap.titlePageOnly"),
    "statutes.textGap.missingInSource": t("statutes.textGap.missingInSource"),
    "statutes.textGap.missingInSourcePart": t(
      "statutes.textGap.missingInSourcePart",
    ),
    "statutes.textGap.mostOfAct": t("statutes.textGap.mostOfAct"),
    "statutes.textGap.other": t("statutes.textGap.other"),
    "statutes.textGap.openOfficialText": t("statutes.textGap.openOfficialText"),
    "statutes.textGap.openFile": t("statutes.textGap.openFile"),
    "common.loading": t("common.loading"),
    "statutes.showCitedPartOnly": t("statutes.showCitedPartOnly"),
    "statutes.showFullProvision": t("statutes.showFullProvision"),
    "aiDisclosure.caseLaw": t("aiDisclosure.caseLaw"),
    // Explicit ReactNode: the inferred `t.rich` result carries React 19's
    // Promise<AwaitedReactNode> member, which promise-function-async flags.
    sourceAttribution: (source, link): ReactNode =>
      t.rich("caseLaw.reader.sourceAttribution", { source, link }),
    dissentByline: (names): ReactNode =>
      t.rich("caseLaw.viewer.dissentByline", {
        bdi: (chunks) => <BidiText>{chunks}</BidiText>,
        names: format.list([...names]),
      }),
    headnoteByAi: (parts): ReactNode =>
      t.rich("caseLaw.viewer.headnoteByAi", parts),
    headnoteByCourt: (parts): ReactNode =>
      t.rich("caseLaw.viewer.headnoteByCourt", {
        ...parts,
        bdi: (chunks) => <BidiText>{chunks}</BidiText>,
      }),
    headnoteFromSource: (parts): ReactNode =>
      t.rich("caseLaw.viewer.headnoteFromSource", {
        ...parts,
        bdi: (chunks) => <BidiText>{chunks}</BidiText>,
      }),
    courtWordsPublished: (court): ReactNode =>
      t.rich("caseLaw.viewer.courtWordsPublished", {
        court,
        bdi: (chunks) => <BidiText>{chunks}</BidiText>,
      }),
    provisionPartTextUnavailable: (provisionLabel) =>
      t("statutes.provisionPartTextUnavailable", { provisionLabel }),
    provisionEffectiveFrom: (date) =>
      t("statutes.provisionEffectiveFrom", { date }),
    wordingStatedUntil: (dates) => t("statutes.wordingStatedUntil", dates),
    statedUntil: (date) => t("statutes.statedUntil", { date }),
    forceUnknownFrom: (from) => t("statutes.forceUnknownFrom", { from }),
    textGapPage: (page) => t("statutes.textGap.page", { page: String(page) }),
    openWithQuote: (label, quote) =>
      t("legalReader.annotations.openWithQuote", { label, quote }),
    formatValidityDate: (date) => formatValidityDate(date, format),
    provisionActText: ({ statuteTitle }) => statuteTitle,
    formatLabelList: (labels) =>
      format.list([...labels], { style: "short", type: "unit" }),
  };
};
