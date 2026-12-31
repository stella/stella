import type { ReactNode } from "react";

import { createTranslator } from "use-intl";

import type { ReaderMessages } from "@stll/decision-reader/reader-adapters";

import catalogues from "../shared/generated/reader-messages.json";
import { appLocale } from "../shared/locale";

export const readerMessages = (hostLocale: string | undefined) => {
  const { locale, formattingLocale } = appLocale(hostLocale);
  const messages = catalogues[locale];
  const t = createTranslator({
    locale: formattingLocale,
    messages: {
      sourceAttribution: messages["caseLaw.reader.sourceAttribution"],
      dissentByline: messages["caseLaw.viewer.dissentByline"],
      headnoteByAi: messages["caseLaw.viewer.headnoteByAi"],
      headnoteByCourt: messages["caseLaw.viewer.headnoteByCourt"],
      headnoteFromSource: messages["caseLaw.viewer.headnoteFromSource"],
      courtWordsPublished: messages["caseLaw.viewer.courtWordsPublished"],
      provisionEffectiveFrom: messages["statutes.provisionEffectiveFrom"],
      wordingStatedUntil: messages["statutes.wordingStatedUntil"],
      statedUntil: messages["statutes.statedUntil"],
      forceUnknownFrom: messages["statutes.forceUnknownFrom"],
      provisionPartTextUnavailable:
        messages["statutes.provisionPartTextUnavailable"],
      openWithQuote: messages["legalReader.annotations.openWithQuote"],
      textGapPage: messages["statutes.textGap.page"],
    },
  });
  return {
    ...messages,
    sourceAttribution: (source, link): ReactNode =>
      t.rich("sourceAttribution", { source, link }),
    dissentByline: (names): ReactNode =>
      t.rich("dissentByline", {
        names: new Intl.ListFormat(formattingLocale).format([...names]),
        bdi: (children) => <bdi>{children}</bdi>,
      }),
    headnoteByAi: (parts): ReactNode => t.rich("headnoteByAi", parts),
    headnoteByCourt: (parts): ReactNode =>
      t.rich("headnoteByCourt", {
        ...parts,
        bdi: (children) => <bdi>{children}</bdi>,
      }),
    headnoteFromSource: (parts): ReactNode =>
      t.rich("headnoteFromSource", {
        ...parts,
        bdi: (children) => <bdi>{children}</bdi>,
      }),
    courtWordsPublished: (court): ReactNode =>
      t.rich("courtWordsPublished", {
        court,
        bdi: (children) => <bdi>{children}</bdi>,
      }),
    provisionEffectiveFrom: (date) => t("provisionEffectiveFrom", { date }),
    wordingStatedUntil: (dates) => t("wordingStatedUntil", dates),
    statedUntil: (date) => t("statedUntil", { date }),
    forceUnknownFrom: (from) => t("forceUnknownFrom", { from }),
    openWithQuote: (label, quote) => t("openWithQuote", { label, quote }),
    textGapPage: (page) => t("textGapPage", { page }),
    provisionPartTextUnavailable: (provisionLabel) =>
      t("provisionPartTextUnavailable", { provisionLabel }),
    provisionActText: ({ statuteTitle }) => statuteTitle,
    formatLabelList: (labels) =>
      new Intl.ListFormat(formattingLocale, {
        style: "short",
        type: "unit",
      }).format([...labels]),
    formatValidityDate: (date) =>
      date === null
        ? null
        : new Intl.DateTimeFormat(formattingLocale, {
            dateStyle: "medium",
            timeZone: "UTC",
          }).format(new Date(date)),
  } satisfies ReaderMessages;
};
