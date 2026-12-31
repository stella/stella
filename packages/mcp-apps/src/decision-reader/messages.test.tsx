import { renderToStaticMarkup } from "react-dom/server";

import { expect, test } from "bun:test";

import {
  ReaderPresentationProvider,
  useReaderMessages,
} from "@stll/decision-reader/reader-adapters";
import { UI_LOCALES } from "@stll/locales";

import catalogues from "../shared/generated/reader-messages.json";
import { READER_MESSAGE_KEYS, READER_TEMPLATE_KEYS } from "./message-keys";
import { readerMessages } from "./messages";

const PROVISION_LABEL = "§ 5 odst. 2";
const DATE = "2026-10-09";
const ANSWER_LABEL = "Open answer";
const QUOTE = "the appeal is admissible";
const PAGE = 1390;
const COURT = "Nejvyšší soud";

const MessageSample = () => {
  const messages = useReaderMessages();
  return (
    <>
      <p>{messages.provisionEffectiveFrom(DATE)}</p>
      <p>{messages.wordingStatedUntil({ from: DATE, date: "2027-01-01" })}</p>
      <p>{messages.statedUntil("2027-01-01")}</p>
      <p>{messages.forceUnknownFrom("2028-01-01")}</p>
      <p>{messages.provisionPartTextUnavailable(PROVISION_LABEL)}</p>
      <p>{messages.openWithQuote(ANSWER_LABEL, QUOTE)}</p>
      <p>{messages.textGapPage(PAGE)}</p>
      <p>{messages.courtWordsPublished(COURT)}</p>
      {Object.values(READER_MESSAGE_KEYS).map((key) => (
        <p key={key}>{messages[key]}</p>
      ))}
    </>
  );
};

for (const locale of UI_LOCALES) {
  test(`MCP reader renders complete localized messages in ${locale}`, () => {
    const messages = readerMessages(locale);
    const catalogue = catalogues[locale];
    expect(Object.keys(catalogue).toSorted()).toEqual(
      [
        ...Object.values(READER_MESSAGE_KEYS),
        ...READER_TEMPLATE_KEYS,
      ].toSorted(),
    );
    for (const key of Object.values(READER_MESSAGE_KEYS)) {
      expect(messages[key]).toBe(catalogue[key]);
      expect(messages[key].length).toBeGreaterThan(0);
    }
    const html = renderToStaticMarkup(
      <ReaderPresentationProvider adapters={{ messages }}>
        <MessageSample />
      </ReaderPresentationProvider>,
    );
    expect(html).toContain(PROVISION_LABEL);
    expect(html).toContain(DATE);
    expect(html).toContain("2027-01-01");
    expect(html).toContain("2028-01-01");
    expect(html).not.toContain("{from}");
    expect(html).not.toContain("{provisionLabel}");
    expect(html).not.toContain("{date}");
    expect(html).toContain(ANSWER_LABEL);
    expect(html).toContain(QUOTE);
    expect(html).not.toContain("{label}");
    expect(html).not.toContain("{quote}");
    // A page number stands as the PDF counts it, without a separator.
    expect(html).toContain(String(PAGE));
    expect(html).not.toContain("{page}");
    // The court's name keeps its own direction inside a sentence of another.
    expect(html).toContain(`<bdi>${COURT}</bdi>`);
    for (const key of Object.values(READER_MESSAGE_KEYS)) {
      expect(html).not.toContain(key);
    }
  });
}

for (const { locale, dateText, unavailableText } of [
  {
    locale: "en",
    dateText: "in force since 2026-10-09",
    unavailableText: "Text of § 5 odst. 2 is not available",
  },
  {
    locale: "cs",
    dateText: "účinné od 2026-10-09",
    unavailableText: "Znění § 5 odst. 2 není k dispozici",
  },
  {
    locale: "ar",
    dateText: "نافذ منذ 2026-10-09",
    unavailableText: "نص § 5 odst. 2 غير متاح",
  },
]) {
  test(`MCP reader interpolates the date and missing part in ${locale}`, () => {
    const html = renderToStaticMarkup(
      <ReaderPresentationProvider
        adapters={{ messages: readerMessages(locale) }}
      >
        <MessageSample />
      </ReaderPresentationProvider>,
    );
    expect(html).toContain(`<p>${dateText}</p>`);
    expect(html).toContain(`<p>${unavailableText}</p>`);
  });
}

for (const { statuteTitle, eli, jurisdiction } of [
  {
    statuteTitle: "Zákon č. 89/2012 Sb., občanský zákoník",
    eli: "https://www.e-sbirka.cz/eli/cz/sb/2012/89",
    jurisdiction: "CZE",
  },
  {
    statuteTitle: "Zákon č. 300/2005 Z. z. Trestný zákon",
    eli: "https://www.slov-lex.sk/eli/sk/zz/2005/300",
    jurisdiction: "SVK",
  },
]) {
  test(`reader preserves the supplied act identification: ${statuteTitle}`, () => {
    expect(
      readerMessages("en").provisionActText({
        documentId: "statute",
        eli,
        jurisdiction,
        anchorId: "paragraf-1",
        provisionLabel: "§ 1",
        statuteTitle,
        versionValidFrom: null,
        versionCount: 1,
        wording: { type: "on_day", day: "2026-01-01" },
      }),
    ).toBe(statuteTitle);
  });
}
