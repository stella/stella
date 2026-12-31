import { describe, expect, test } from "bun:test";
import { encodeHTML } from "entities";
import * as fc from "fast-check";
import * as v from "valibot";

import { containsTagLikeMarkup } from "@stll/case-law-ingestion-core/plain-text-markup";
import { assertProperty } from "@stll/property-testing";

import {
  type PlainText,
  PlainTextError,
  toPlainText,
  toPlainTextMetadata,
} from "@/api/lib/case-law/plain-text";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

describe("plain text preserves publisher wording without presentation syntax", () => {
  test.each([
    ["<<i diritti>>", "<<i diritti>>"],
    ["<<b>>", "<<b>>"],
    ["<<a parità di condizioni>>", "<<a parità di condizioni>>"],
    ["<omissis>", "<omissis>"],
    ["a<b and c>d", "a<b and c>d"],
    ["<nella specie>", "<nella specie>"],
    ["<b>x</b>", "x"],
    ["<P class='a'>", ""],
    ["<td nowrap>", ""],
    ['<a href="x"title="y">Court</a>', "Court"],
    ["<td align=left width>Court</td>", "Court"],
    ["<a download>Act</a>", "Act"],
    ["<details open>Act</details>", "Act"],
    ["<div itemscope>Act</div>", "Act"],
    ["<br/>", ""],
    ['<a title="a > b">', ""],
    ["<o:p>", ""],
    ["<!--note-->", ""],
    ["<![CDATA[words]]>", "words"],
    ["<?xml version='1.0'?>", ""],
    ["a < b", "a < b"],
    ["§ 5 < 3", "§ 5 < 3"],
    ["x<y", "x<y"],
    ["<-", "<-"],
    ["<p\u00a0>", "<p\u00a0>"],
    ["<p\uFEFF>", "<p\uFEFF>"],
    [
      "<span class='court'>Nejvyšší soud</span><br/>Česká republika",
      "Nejvyšší soud Česká republika",
    ],
    ["<p>Najvyšší súd</p><!-- poznámka -->", "Najvyšší súd"],
    ['<span title="30 days > deadline">Court</span>', "Court"],
    ["<span title='claim < limit'>Court</span>", "Court"],
    ["<![CDATA[Sąd Najwyższy]]>", "Sąd Najwyższy"],
    ["&amp;lt;p&amp;gt;Kúria&amp;lt;/p&amp;gt;", "Kúria"],
    ["&quot;Supreme Court&quot; &#x26; &#38;", '"Supreme Court" & &'],
    ["<?xml version='1.0'?><b>Bundesgerichtshof</b>", "Bundesgerichtshof"],
    ["one\r\n\r\n\r\n two\t words", "one\n\ntwo words"],
    // The separator left by the inner span forms prose, not an element.
    ["<sp<span>an>hidden</span>", "<sp an>hidden"],
    ["<<b>testo</b>>", "< testo >"],
    ["<sp<!--note-->an>hidden</span>", "hidden"],
    ["<<b<!--note-->>>", "<<b>>"],
    ["<ſpan> <Kbd>", "<ſpan> <Kbd>"],
  ])("normalizes %s", (raw, expected) => {
    const output = toPlainText(raw).unwrap();
    expect(output === expected).toBe(true);
    expect(containsTagLikeMarkup(output)).toBe(false);
    expect(toPlainText(output).unwrap()).toBe(output);
  });

  test.each([
    "{\\rtf1\\ansi court}",
    '"{\\rtf1\\ansi court}"',
    "{\\rtf1 court}",
    "{\\*\\generator x} court",
    "\\par\\pard court",
    "\\pard \\plain court",
    "&#92;par&#92;pard court",
    "&amp;#123;&amp;#92;rtf1 court",
    "court \\'e8",
  ])("rejects RTF document syntax %s", (raw) => {
    const result = toPlainText(raw);
    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error).toBeInstanceOf(PlainTextError);
      expect(result.error.reason).toBe("rtf-syntax");
    }
  });

  test("malformed runtime input returns a typed decoding failure", () => {
    const result = toPlainText(asTestRaw<string>(null));
    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error).toBeInstanceOf(PlainTextError);
      expect(result.error.reason).toBe("entity-decode-failed");
    }
  });

  test.each(["A\\~B", "\\{", "\\}"])(
    "lone RTF control symbols remain literal publisher text: %s",
    (raw) => {
      expect(toPlainText(raw).unwrap().toString()).toBe(raw);
    },
  );

  // Invented OCR-shaped court text and paths in several scripts.
  test.each([
    ["\\par court", "\\par court"],
    ["&#92;par court", "\\par court"],
    ["&amp;#92;rtf1 court", "\\rtf1 court"],
    ["the court \\vas asked", "the court \\vas asked"],
    ["District Judge \\~ said", "District Judge \\~ said"],
    ["ta\\modify the order", "ta\\modify the order"],
    ["\\par one \\par two", "\\par one \\par two"],
    ["HKEY Software\\Vendor\\App", "HKEY Software\\Vendor\\App"],
    ["{\\rtf1_label}", "{\\rtf1_label}"],
    ["{\\*\\generator_label}", "{\\*\\generator_label}"],
    ["суд \\vas решил", "суд \\vas решил"],
    ["το δικαστήριο \\i αποφάσισε", "το δικαστήριο \\i αποφάσισε"],
    ["法院\\par判决", "法院\\par判决"],
  ])("a literal backslash is publisher text: %s", (raw, expected) => {
    expect(toPlainText(raw).unwrap().toString()).toBe(expected);
  });

  test("one backslashed word in court text stays; an RTF signature is rejected", async () => {
    const courtText = fc
      .string({ unit: "grapheme", maxLength: 60 })
      // No backslash, brace, quote, markup or entity of its own.
      .map((text) => text.replaceAll(/[\\{<>&"'`“”‘’]/gu, ""));
    await assertProperty(
      "one backslashed word in court text stays; an RTF signature is rejected",
      fc.property(
        courtText,
        fc.stringMatching(/^[a-zA-Z]{1,12}$/u),
        (text, word) => {
          const literal = toPlainText(`${text} \\${word} ${text}`);
          expect(literal.isOk()).toBe(true);
          expect(literal.unwrap().toString()).toContain(`\\${word}`);
          const signed = toPlainText(`${text} {\\rtf1 ${text}`);
          expect(signed.isErr()).toBe(true);
          if (signed.isErr()) {
            expect(signed.error.reason).toBe("rtf-syntax");
          }
        },
      ),
    );
  });

  test.each([Number.NaN, Infinity, -Infinity])(
    "non-finite metadata numbers are rejected at every nesting level: %s",
    (value) => {
      for (const metadata of [value, { nested: [{ value }] }]) {
        const result = toPlainTextMetadata(metadata);
        expect(result.isErr()).toBe(true);
        if (result.isErr()) {
          expect(result.error.reason).toBe("unsupported-metadata");
        }
      }
    },
  );

  test("a public brand name cannot construct the private plain-text proof", () => {
    const publicBrand = v.parse(
      v.pipe(v.string(), v.brand("PlainText")),
      "Court",
    );
    // @ts-expect-error Only the private sanitizer brand satisfies PlainText.
    const forged: PlainText = publicBrand;
    expect(forged.toString()).toBe("Court");
  });

  test("normalizes every nested metadata string while preserving JSON scalars", () => {
    expect(
      Bun.deepEquals(
        toPlainTextMetadata({
          labels: ["<b>Soud</b>", { label: "&amp;lt;br/&amp;gt;Court" }],
          count: 5,
          enabled: false,
          missing: null,
        }).unwrap(),
        {
          labels: ["Soud", { label: "Court" }],
          count: 5,
          enabled: false,
          missing: null,
        },
      ),
    ).toBe(true);
    const rejected = toPlainTextMetadata(new Date());
    expect(rejected.isErr()).toBe(true);
    if (rejected.isErr()) {
      expect(rejected.error.reason).toBe("unsupported-metadata");
    }
    const nested = toPlainTextMetadata({ nested: ["court", new Date()] });
    expect(nested.isErr()).toBe(true);
    if (nested.isErr()) {
      expect(nested.error.reason).toBe("unsupported-metadata");
    }
    expect(
      Bun.deepEquals(
        toPlainTextMetadata({ nested: ["court", "\\par kept"] }).unwrap(),
        { nested: ["court", "\\par kept"] },
      ),
    ).toBe(true);
    const encodedSyntax = toPlainTextMetadata({
      nested: ["court", "\\par\\pard broken"],
    });
    expect(encodedSyntax.isErr()).toBe(true);
    if (encodedSyntax.isErr()) {
      expect(encodedSyntax.error.reason).toBe("rtf-syntax");
    }
  });

  test("letters outside markup survive normalization in order", async () => {
    await assertProperty(
      "letters outside markup survive normalization in order",
      fc.property(
        fc.array(
          fc.tuple(
            fc.stringMatching(/^[a-zA-Z]{1,12}$/u),
            fc.constantFrom(
              "<b>",
              "</B>",
              "<sPaN Title='a < b'>",
              "<TD CHECKED>",
              "<o:p>",
              "<!--note-->",
              "<?Xml ?>",
              "<![CDATA[]]>",
            ),
          ),
          { minLength: 1, maxLength: 30 },
        ),
        (pairs) => {
          const output = toPlainText(pairs.flat().join("")).unwrap();
          expect(output.replaceAll(" ", "")).toBe(
            pairs.map(([word]) => word).join(""),
          );
          expect(containsTagLikeMarkup(output)).toBe(false);
          expect(toPlainText(output).unwrap()).toBe(output);
        },
      ),
      { numRuns: 300 },
    );
  });

  test("successful output is a markup-free fixed point over arbitrary input", async () => {
    await assertProperty(
      "successful output is a markup-free fixed point over arbitrary input",
      fc.property(fc.string(), (raw) => {
        const result = toPlainText(raw);
        if (result.isErr()) {
          expect(result.error).toBeInstanceOf(PlainTextError);
          return;
        }
        const output = result.value;
        expect(containsTagLikeMarkup(output)).toBe(false);
        expect(toPlainText(output).unwrap()).toBe(output);
      }),
      { numRuns: 300 },
    );
  });

  test("nested publisher encodings preserve wording and normalize structural whitespace", async () => {
    await assertProperty(
      "nested publisher encodings preserve wording and normalize structural whitespace",
      fc.property(
        fc.array(
          fc.constantFrom(
            "Český",
            "Najvyšší",
            "Sąd",
            "Kúria",
            "東京",
            "المحكمة",
          ),
          { minLength: 1, maxLength: 8 },
        ),
        fc.integer({ min: 1, max: 12 }),
        fc.constantFrom("<span title='a > b'>", "<p>", "<b>"),
        (words, depth, opening) => {
          const expected = `${words.join(" ")}\n\nCourt`;
          let raw = `${opening} \t${words.join(" \t ")}\r\n\r\n\r\n Court </span><!-- publisher note -->`;
          for (let layer = 0; layer < depth; layer++) {
            raw = encodeHTML(raw);
          }
          const output = toPlainText(raw).unwrap();
          expect(output.toString()).toBe(expected);
          expect(toPlainText(output).unwrap()).toBe(output);
          expect(containsTagLikeMarkup(output)).toBe(false);
          let nestedRaw: unknown = raw;
          let nestedExpected: unknown = expected;
          for (let layer = 0; layer < depth; layer++) {
            nestedRaw = layer % 2 === 0 ? [nestedRaw] : { label: nestedRaw };
            nestedExpected =
              layer % 2 === 0 ? [nestedExpected] : { label: nestedExpected };
          }
          expect(
            Bun.deepEquals(
              toPlainTextMetadata(nestedRaw).unwrap(),
              nestedExpected,
            ),
          ).toBe(true);
        },
      ),
      { numRuns: 150 },
    );
  });

  test("numeric entity encodings round trip language-blind publisher text", async () => {
    const letter = fc.constantFrom(
      ..."Český Najvyšší Sąd Kúria Supreme Bundesgerichtshof 東京 المحكمة".split(
        "",
      ),
    );
    await assertProperty(
      "numeric entity encodings round trip language-blind publisher text",
      fc.property(
        fc.array(letter, { minLength: 1, maxLength: 80 }),
        (letters) => {
          const raw = letters.join("");
          const encoded = letters
            .map((character) => `&#${String(character.codePointAt(0))};`)
            .join("");
          expect(toPlainText(encoded).unwrap()).toBe(toPlainText(raw).unwrap());
        },
      ),
      { numRuns: 200 },
    );
  });

  test("contract-recognized structures cannot survive nested encoding or removal", async () => {
    await assertProperty(
      "contract-recognized structures cannot survive nested encoding or removal",
      fc.property(
        fc.constantFrom(
          "<br>",
          "<br/>",
          "<span x='y'>",
          "</p>",
          "<!--",
          "<![CDATA[",
          "<?xml",
        ),
        fc.integer({ min: 0, max: 12 }),
        (tag, depth) => {
          let raw = `${tag}court`;
          for (let index = 0; index < depth; index++) {
            raw = raw
              .replaceAll("&", "&amp;")
              .replaceAll("<", "&lt;")
              .replaceAll(">", "&gt;");
          }
          const output = toPlainText(raw).unwrap();
          expect(containsTagLikeMarkup(output)).toBe(false);
          expect(toPlainText(output).unwrap()).toBe(output);
        },
      ),
      { numRuns: 200 },
    );
  });
});
