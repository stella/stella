import { expect, test } from "bun:test";
import fc from "fast-check";

import { parseBrTjdftDocument } from "@stll/case-law-parsers/br-tjdft";
import { parseRegionalDecision } from "@stll/case-law-parsers/cz-regional";
import {
  decodeHtmlReferencesOnce,
  stripHtml,
} from "@stll/case-law-parsers/strip-html";
import { assertProperty } from "@stll/property-testing";

/**
 * What a court can print: words, signs, and literal references or markup
 * examples it quotes as text.
 */
const printed = fc
  .array(
    fc.constantFrom(
      "rozsudek",
      "R&D",
      "a < b > c",
      "§ 3",
      "&lt;",
      "&gt;",
      "&amp;",
      "&amp;sect;",
      "&sect;",
      "&#167;",
      "&#x00A7;",
      "&nbsp;",
      "<b>tučně</b>",
      "<p>",
      "LS&M",
      " ",
    ),
    { minLength: 1, maxLength: 12 },
  )
  .map((parts) => parts.join(""))
  .filter((text) => text.trim() !== "");

/** How a publisher writes printed text into HTML: one layer of escapes. */
const htmlEncoded = (text: string): string =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const spaced = (text: string): string => text.replace(/\s+/gu, " ").trim();

test("a once-encoded publisher text reads back as the court printed it", () => {
  assertProperty(
    "a once-encoded publisher text reads back as the court printed it",
    fc.property(printed, (text) => {
      expect(decodeHtmlReferencesOnce(htmlEncoded(text))).toBe(text);
      expect(stripHtml(`<p>${htmlEncoded(text)}</p>`)).toBe(text.trim());
    }),
  );
});

const tjdft = (
  content: Parameters<typeof parseBrTjdftDocument>[0]["content"],
) =>
  parseBrTjdftDocument({
    content,
    documentId: "property-fixture",
    caseNumber: "property-fixture",
    court: "Tribunal de Justiça do Distrito Federal e dos Territórios",
    decisionDate: undefined,
    decisionType: undefined,
    sourceUrl: "https://example.invalid/property-fixture",
  });

test("the Federal District court's plain fields, encoded once, read back as printed", () => {
  assertProperty(
    "the Federal District court's plain fields, encoded once, read back as printed",
    fc.property(printed, printed, (ementa, decisao) => {
      const text = tjdft({ type: "text", text: htmlEncoded(ementa) });
      expect(spaced(text.fulltext)).toBe(spaced(ementa));
      const record = tjdft({
        type: "record",
        ementa: htmlEncoded(ementa),
        decisao: htmlEncoded(decisao),
      });
      expect(spaced(record.fulltext)).toBe(spaced(`${ementa} ${decisao}`));
    }),
  );
});

test("a regional court's section text read as its HTML keeps what was printed", () => {
  assertProperty(
    "a regional court's section text read as its HTML keeps what was printed",
    fc.property(printed, (verdict) => {
      const parsed = parseRegionalDecision({
        caseNumber: "12 C 1/2026",
        ecli: undefined,
        court: "Okresní soud",
        decisionDate: undefined,
        decisionType: undefined,
        sourceUrl: undefined,
        header: [],
        verdict: [],
        justification: [],
        information: [],
        styles: [],
        verdictText: `<b>${htmlEncoded(verdict)}</b>`,
        justificationText: "",
      });
      expect(spaced(parsed.fulltext)).toContain(spaced(verdict));
      expect(spaced(parsed.fulltext)).not.toContain(`<b>${spaced(verdict)}`);
    }),
  );
});
