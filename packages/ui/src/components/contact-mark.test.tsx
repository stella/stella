import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, test } from "bun:test";

import { ContactMark } from "./contact-mark";
import {
  CONTACT_MARK_FONT_SIZE,
  contactMarkFontSize,
  contactMarkInitials,
  contactMarkTileColor,
} from "./contact-mark.shared";

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const segment = (text: string) => graphemes.segment(text);

describe("contactMarkInitials", () => {
  test.each([
    { name: "Adolf Born", initials: "AB" },
    { name: "Maria da Silva Souza", initials: "MS" },
    { name: "Jan van Houten", initials: "JH" },
    { name: "JUDr. Tomáš Havelka, Ph.D.", initials: "TH" },
    { name: "Tomáš Havelka MBA", initials: "TH" },
    { name: "T. Havelka", initials: "TH" },
    { name: "A.J. Cook", initials: "AC" },
    { name: "ilse brandt", initials: "IB" },
    { name: "Madonna", initials: "M" },
    { name: "Émile Zola", initials: "ÉZ" },
    { name: "Čeněk Dvořák", initials: "ČD" },
    { name: "王小明", initials: "王" },
    { name: "김 민수", initials: "김민" },
    { name: "Dr.", initials: "D" },
    { name: "Dr Alex Reed", initials: "AR" },
  ])("marks the person $name as $initials", ({ name, initials }) => {
    expect(contactMarkInitials({ type: "person", name, segment })).toBe(
      initials,
    );
  });

  test.each([
    { name: "Apple Inc.", initials: "A" },
    { name: "Padaria Pão Quente Ltda", initials: "PP" },
    { name: "Havelka a syn, s.r.o.", initials: "H" },
    { name: "Stavby Morava spol. s r. o.", initials: "SM" },
    { name: "Kowalski Sp. z o.o.", initials: "K" },
    { name: "Müller Bau GmbH & Co. KG", initials: "MB" },
    { name: "Smith, Jones & Partners LLP", initials: "SJ" },
    { name: "„Dobrá firma“ a.s.", initials: "DF" },
    { name: "eBay Inc", initials: "E" },
    { name: "Law of the Sea Institute", initials: "LS" },
    { name: "abc def", initials: "A" },
    { name: "red Maple", initials: "RM" },
    { name: "Aster S. R.O.", initials: "A" },
    { name: "3M Company", initials: "3" },
    { name: "Inc", initials: "I" },
    { name: "Ltd Co", initials: "L" },
  ])("marks the organization $name as $initials", ({ name, initials }) => {
    expect(contactMarkInitials({ type: "organization", name, segment })).toBe(
      initials,
    );
  });

  test.each([null, undefined, "", "   ", " — ⚖️ "])(
    "finds no initials in %p",
    (name) => {
      expect(contactMarkInitials({ type: "person", name, segment })).toBeNull();
    },
  );

  test("cases initials in the given locale", () => {
    expect(
      contactMarkInitials({
        type: "person",
        name: "ilker işık",
        locale: "tr",
        segment,
      }),
    ).toBe("İİ");
  });

  test("fills the native tile with a tenth of the text colour", () => {
    expect(contactMarkTileColor("#F5F5F5")).toBe("#F5F5F51a");
    expect(contactMarkTileColor(undefined)).toBeUndefined();
    expect(contactMarkTileColor("rgb(0 0 0)")).toBeUndefined();
  });

  test("sizes letters by grapheme count", () => {
    expect(contactMarkFontSize("A", segment)).toBe(CONTACT_MARK_FONT_SIZE[1]);
    expect(contactMarkFontSize("AB", segment)).toBe(CONTACT_MARK_FONT_SIZE[2]);
    expect(contactMarkFontSize("Č", segment)).toBe(CONTACT_MARK_FONT_SIZE[1]);
  });
});

describe("ContactMark", () => {
  test("draws a person as a circle with initials", () => {
    const markup = renderToStaticMarkup(
      <ContactMark className="size-5" name="Adolf Born" type="person" />,
    );
    expect(markup).toContain('aria-hidden="true"');
    expect(markup).toContain('data-slot="contact-mark"');
    expect(markup).toContain('data-contact-type="person"');
    expect(markup).toContain('rx="12"');
    expect(markup).toContain(">AB</text>");
    expect(markup).toContain("size-5");
    expect(markup).not.toContain("size-6");
  });

  test("draws an organization as a rounded square", () => {
    const markup = renderToStaticMarkup(
      <ContactMark name="Apple Inc." type="organization" />,
    );
    expect(markup).toContain('rx="5"');
    expect(markup).toContain(">A</text>");
  });

  test("falls back to the type's glyph without a name", () => {
    const markup = renderToStaticMarkup(
      <ContactMark name="" type="organization" />,
    );
    expect(markup).not.toContain("<text");
    expect(markup).toContain("lucide");
  });
});
