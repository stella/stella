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
    { name: "Alfa Beta", initials: "AB" },
    { name: "Modrá da Skála Stráň", initials: "MS" },
    { name: "Jaro van Hora", initials: "JH" },
    { name: "JUDr. Tereza Hlaváčková, Ph.D.", initials: "TH" },
    { name: "Tereza Hlaváčková MBA", initials: "TH" },
    { name: "T. Hlaváčková", initials: "TH" },
    { name: "A.J. Cedr", initials: "AC" },
    { name: "inkoust barva", initials: "IB" },
    { name: "Mozaika", initials: "M" },
    { name: "Éter Zóna", initials: "ÉZ" },
    { name: "Čtvrtek Dvůr", initials: "ČD" },
    { name: "欧阳思远", initials: "欧" },
    { name: "한 서연", initials: "한서" },
    { name: "Dr.", initials: "D" },
    { name: "Dr Alfa Rosa", initials: "AR" },
  ])("marks the person $name as $initials", ({ name, initials }) => {
    expect(contactMarkInitials({ type: "person", name, segment })).toBe(
      initials,
    );
  });

  test.each([
    { name: "Maple Inc.", initials: "M" },
    { name: "Padaria Pão Quente Ltda", initials: "PP" },
    { name: "Hvězda a syn, s.r.o.", initials: "H" },
    { name: "Stavby Modrá spol. s r. o.", initials: "SM" },
    { name: "Kamień Sp. z o.o.", initials: "K" },
    { name: "Mühle Bau GmbH & Co. KG", initials: "MB" },
    { name: "Stone, Jetty & Partners LLP", initials: "SJ" },
    { name: "„Dobrá firma“ a.s.", initials: "DF" },
    { name: "eShop Inc", initials: "E" },
    { name: "Law of the Sky Institute", initials: "LS" },
    { name: "abc def", initials: "A" },
    { name: "red Maple", initials: "RM" },
    { name: "Aster S. R.O.", initials: "A" },
    { name: "3D Company", initials: "3" },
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
        name: "ilk iş",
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
      <ContactMark className="size-5" name="Alfa Beta" type="person" />,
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
      <ContactMark name="Maple Inc." type="organization" />,
    );
    expect(markup).toContain('rx="5"');
    expect(markup).toContain(">M</text>");
  });

  test("falls back to the type's glyph without a name", () => {
    const markup = renderToStaticMarkup(
      <ContactMark name="" type="organization" />,
    );
    expect(markup).not.toContain("<text");
    expect(markup).toContain("lucide");
  });
});
