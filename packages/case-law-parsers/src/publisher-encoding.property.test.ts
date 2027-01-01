import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { parseBrTjdftDocument } from "@stll/case-law-parsers/br-tjdft";
import { parseRegionalDecision } from "@stll/case-law-parsers/cz-regional";
import {
  parsePlCommonCourtDecision,
  parsePlDecisionContent,
} from "@stll/case-law-parsers/pl-courts";
import { readPlNcourtContent } from "@stll/case-law-parsers/pl-ncourt";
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

test("a once-encoded publisher text reads back as the court printed it", async () => {
  await assertProperty(
    "a once-encoded publisher text reads back as the court printed it",
    fc.property(printed, (text) => {
      expect(decodeHtmlReferencesOnce(htmlEncoded(text))).toBe(text);
      expect(stripHtml({ html: `<p>${htmlEncoded(text)}</p>` })).toBe(
        text.trim(),
      );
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

test("the Federal District court's plain fields, encoded once, read back as printed", async () => {
  await assertProperty(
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

test("a regional court's section text read as its HTML keeps what was printed", async () => {
  await assertProperty(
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

/**
 * How an HTML publisher may also write the signs Polish decisions print:
 * named references beside the three escapes.
 */
const htmlNamedEncoded = (text: string): string =>
  htmlEncoded(text)
    .replaceAll("§", "&sect;")
    .replaceAll('"', "&quot;")
    .replaceAll("„", "&bdquo;")
    .replaceAll("”", "&rdquo;");

const polishPrinted = fc
  .tuple(
    printed,
    fc.constantFrom("§ 12", '"cytat"', "„orzeczenie”", "art. 5 § 2", ""),
  )
  .map(([text, sign]) => `${text} ${sign}`.trim());

const plDecision = (content: string) =>
  parsePlDecisionContent({
    scripts: {
      sup: "unwrap-output-unchanged",
      sub: "unwrap-output-unchanged",
    },
    caseNumber: "KIO 1/26",
    ecli: undefined,
    court: "Krajowa Izba Odwoławcza",
    decisionDate: undefined,
    decisionType: undefined,
    sourceUrl: undefined,
    documentUrl: undefined,
    content,
    keywords: [],
    statutes: [],
    documentId: "property-fixture",
  });

test("a Polish document served as HTML without markup reads back as printed", async () => {
  await assertProperty(
    "a Polish document served as HTML without markup reads back as printed",
    fc.property(polishPrinted, (text) => {
      for (const content of [htmlEncoded(text), htmlNamedEncoded(text)]) {
        expect(spaced(plDecision(content).fulltext)).toBe(spaced(text));
      }
    }),
  );
});

/** How the portal's XML carries printed text: one layer of XML escapes. */
const xmlEncoded = (text: string): string =>
  htmlEncoded(text).replaceAll('"', "&quot;");

const ncourtBlock = fc.oneof(
  polishPrinted.map((text) => ({ text, xml: xmlEncoded(text) })),
  polishPrinted.map((text) => ({
    text,
    xml: `<xText>${xmlEncoded(text)}</xText>`,
  })),
  polishPrinted.map((text) => ({
    text,
    xml: `<xTitle>${xmlEncoded(text)}</xTitle>`,
  })),
  polishPrinted.map((text) => ({
    text,
    xml: `<xUnknown>${xmlEncoded(text)}</xUnknown>`,
  })),
);

test("a common court portal document is decoded once after its XML layer", async () => {
  await assertProperty(
    "a common court portal document is decoded once after its XML layer",
    fc.property(
      fc.array(ncourtBlock, { minLength: 1, maxLength: 4 }),
      (blocks) => {
        const content = readPlNcourtContent(
          `<xPart><xName>Wyrok</xName>${blocks.map(({ xml }) => xml).join("\n")}</xPart>`,
        );
        expect(content).not.toBeNull();
        const html = content?.html ?? "";
        // The renderer tags every block it writes, so the parser's
        // plain-text branch never sees it.
        expect(html).toMatch(/<[a-z][\s\S]*>/iu);
        const parsed = parsePlCommonCourtDecision(
          {
            scripts: {
              sup: "unwrap-output-unchanged",
              sub: "unwrap-output-unchanged",
            },
            caseNumber: "I C 1/26",
            ecli: undefined,
            court: "Sąd Rejonowy",
            decisionDate: undefined,
            decisionType: undefined,
            sourceUrl: undefined,
            documentUrl: undefined,
            content: html,
            keywords: [],
            statutes: [],
            documentId: "property-fixture",
          },
          "pl-ncourt",
        );
        expect(spaced(parsed.fulltext)).toBe(
          spaced(blocks.map(({ text }) => text).join(" ")),
        );
      },
    ),
  );
});
