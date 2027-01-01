import { describe, expect, test } from "bun:test";
/**
 * Letter-spaced emphasis in recorded decisions, read the one way the owner
 * (`collapseLetterSpacing` in `@stll/text-normalize`) reads it, in every
 * parser that meets it. Asserted on the text the stored inlines draw, not
 * only on the folded `plainText`: a reader shows the inlines.
 */
import { readdir } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import * as v from "valibot";

import { parseNsDecisionHtml as uncheckedParseNsDecisionHtml } from "@stll/case-law-parsers/cz-ns";
import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";
import {
  parsePlDecisionContent as uncheckedParsePlDecisionContent,
  PL_DECISION_MARKUP,
} from "@stll/case-law-parsers/pl-courts";
import { readPlKioLayout } from "@stll/case-law-parsers/pl-kio-layout";
import { readPlNcourtContent } from "@stll/case-law-parsers/pl-ncourt";
import { parseSkDecisionPdf as uncheckedParseSkDecisionPdf } from "@stll/case-law-parsers/sk-courts";
import { parseSkUsDocumentXhtml as uncheckedParseSkUsDocumentXhtml } from "@stll/case-law-parsers/sk-us";
import { parseDocx } from "@stll/folio-core/server";
import { load } from "@stll/html";
import { isText } from "@stll/html/nodes";
import { type Block, plainTextOf } from "@stll/legal-ast/document-ast";
import { initSync, PdfDocument } from "@stll/pdf-engine";
import enginePath from "@stll/pdf-engine/darkline.wasm" with { type: "file" };

import {
  COURT_WORDS,
  courtWordsIn,
  WHOLE_WORDS,
} from "../../text-normalize/src/court-words";
import { collapseSpacedLetters } from "../../text-normalize/src/letter-spacing";
import { publishedSpacing } from "../../text-normalize/tests/published-spacing";
import { PARSER_FIXTURES_DIR } from "./parser-fixtures-dir";
import { readRtf } from "./rtf-reader";

const parseNsDecisionHtml = guardParser(uncheckedParseNsDecisionHtml);
const parsePlDecisionContent = guardParser(uncheckedParsePlDecisionContent);
const parseSkUsDocumentXhtml = guardParser(uncheckedParseSkUsDocumentXhtml);
const parseSkDecisionPdf = guardParser(uncheckedParseSkDecisionPdf);

const FIXTURES = PARSER_FIXTURES_DIR;

const bytesOf = async (name: string): Promise<Uint8Array> => {
  const bytes = new Uint8Array(
    await Bun.file(new URL(name, FIXTURES)).arrayBuffer(),
  );
  return name.endsWith(".gz") ? new Uint8Array(gunzipSync(bytes)) : bytes;
};

const textOf = async (name: string): Promise<string> =>
  new TextDecoder().decode(await bytesOf(name));

type Read = { type: Block["type"]; role: string | undefined; text: string };

/** Paragraphs and headings as the reader draws their inlines. */
const read = (blocks: readonly Block[]): Read[] =>
  blocks.flatMap((block) =>
    block.type === "paragraph" || block.type === "heading"
      ? [
          {
            type: block.type,
            role: block.role,
            text: plainTextOf(block.inlines).replaceAll(/\s+/gu, " ").trim(),
          },
        ]
      : [],
  );

/** Four single letters a space apart: a spaced word left unread. */
const SPACED_RUN = /(?<!\S)(?:\p{L}\p{M}* ){3}\p{L}(?!\S)/u;

const unreadRuns = (blocks: readonly Read[]): string[] =>
  blocks.flatMap(({ text }) => (SPACED_RUN.test(text) ? [text] : []));

describe("Slovak Constitutional Court: IV. ÚS 135/2025", () => {
  const blocks = async () => {
    const payload: unknown = JSON.parse(
      await textOf("sk-us-iv-us-135-2025.content.json.gz"),
    );
    const content =
      typeof payload === "object" &&
      payload !== null &&
      "content" in payload &&
      typeof payload.content === "string"
        ? payload.content
        : "";
    expect(content).not.toBe("");
    return read(
      parseSkUsDocumentXhtml({
        xhtml: Buffer.from(content, "base64").toString("utf-8"),
        caseNumber: "IV. ÚS 135/2025",
        ecli: undefined,
        court: "Ústavný súd SR",
        decisionDate: undefined,
        decisionType: undefined,
        documentUrl: "https://www.ustavnysud.sk/docDownload/fixture",
      }).documentAst.blocks,
    );
  };

  // The file cuts its spaced verbs into uneven chunks no line prints whole:
  // `p ri k azu je`, `n evyh ovu je.`
  test("the operative verbs read whole", async () => {
    const holding = (await blocks()).filter(({ role }) => role === "holding");
    expect(holding.map(({ text }) => text)).toEqual([
      expect.stringContaining("B2-8C/7/2022 bolo porušené základné právo"),
      "2. Mestskému súdu Bratislava IV prikazuje v konaní sp. zn. B2-8C/7/2022 konať bez zbytočných prieťahov.",
      expect.stringContaining(
        "3. Mestský súd Bratislava IV je povinný nahradiť",
      ),
      "4. Vo zvyšnej časti ústavnej sťažnosti nevyhovuje.",
    ]);
  });

  test("NÁLEZ is the decision's title", async () => {
    expect((await blocks()).slice(0, 2)).toEqual([
      {
        type: "paragraph",
        role: "opening-formula",
        text: "SLOVENSKÁ REPUBLIKA",
      },
      { type: "heading", role: "decision-title", text: "NÁLEZ" },
    ]);
  });
});

describe("short spaced words beside spaced verbs", () => {
  test("Supreme Court 5 Tdo 242/2005: `s e` reads `se`", async () => {
    const parsed = parseNsDecisionHtml({
      documentId: "fixture",
      webUrl: "https://rozhodnuti.nsoud.cz/fixture",
      printUrl: "https://rozhodnuti.nsoud.cz/fixture/print",
      webHtml: "",
      printHtml: await textOf("cz-ns-5-tdo-242-2005.print.html.gz"),
    });
    const holding = read(parsed.documentAst.blocks)
      .filter(({ role }) => role === "holding")
      .map(({ text }) => text);
    expect(holding).toContainEqual(
      expect.stringMatching(
        /^Podle § 265k odst\. 1 tr\. ř\. se zrušují rozsudek /u,
      ),
    );
    expect(holding).toContainEqual(
      expect.stringMatching(
        /^Podle § 265l odst\. 1 tr\. ř\. se Okresnímu soudu ve Svitavách přikazuje, aby /u,
      ),
    );
  });

  // The text layer keeps the gaps only roughly, and breaks `j e` over a line.
  test("district court 19C/150/2006: `j e` over a line and `s a` read as words", async () => {
    const parsed = await parseSkDecisionPdf({
      pdfBytes: await bytesOf("sk-courts-19c-150-2006.pdf"),
      caseNumber: "19C/150/2006",
      ecli: undefined,
      court: "Okresný súd Trenčín",
      decisionDate: undefined,
      decisionType: undefined,
    });
    const blocks = read(parsed.documentAst.blocks);
    const holding = blocks.filter(({ role }) => role === "holding");
    expect(holding.map(({ text }) => text)).toEqual([
      "Určuje sa, že výpoveď daná žalobcovi listom žalovaného, ktorá bola doručená žalobcovi 7.8.2006 je neplatná.",
      "Žalobcovi sa náhrada trov konania nepriznáva.",
    ]);
    expect(unreadRuns(blocks)).toEqual([]);
  });
});

describe("Polish courts read spaced headings and verbs as words", () => {
  test("KIO 1589/18: the reasons heading", async () => {
    const { documentAst } = parsePlDecisionContent({
      caseNumber: "KIO 1589/18",
      ecli: undefined,
      court: "Krajowa Izba Odwoławcza",
      decisionDate: undefined,
      decisionType: "wyrok",
      sourceUrl: undefined,
      documentUrl: undefined,
      content: await textOf("pl-kio-content-9302.html.gz"),
      loadHtml: (html) => {
        const $ = load(html);
        readPlKioLayout($);
        return $;
      },
      keywords: [],
      statutes: [],
      documentId: "9302",
      scripts: { sup: "keep", sub: "unwrap-output-unchanged" },
    });
    const blocks = read(documentAst.blocks);
    expect(blocks.map(({ text }) => text)).toContain("Uzasadnienie");
    expect(unreadRuns(blocks)).toEqual([]);
  });

  test("IV Kz 73/19: the operative verb", async () => {
    const content = readPlNcourtContent(
      await textOf("pl-ncourt-iv-kz-73-19.xml.gz"),
    );
    expect(content).not.toBeNull();
    const { documentAst } = parsePlDecisionContent({
      caseNumber: "IV Kz 73/19",
      ecli: undefined,
      court: "Sąd Okręgowy w Legnicy",
      decisionDate: undefined,
      decisionType: undefined,
      sourceUrl: undefined,
      documentUrl: undefined,
      content: content?.html ?? "",
      keywords: [],
      statutes: [],
      documentId: "IV Kz 73/19",
      sourceSystem: "orzeczenia.ms.gov.pl",
      scripts: { sup: "keep", sub: "unwrap-output-unchanged" },
      markup: PL_DECISION_MARKUP.COMMON_COURT,
    });
    const blocks = read(documentAst.blocks);
    expect(blocks.map(({ text }) => text)).toContain("postanawia");
    expect(unreadRuns(blocks)).toEqual([]);
  });

  test("II UKN 93/00: legacy plain text", async () => {
    const payload: unknown = JSON.parse(
      await textOf("pl-courts-saos-80119.json.gz"),
    );
    const data =
      typeof payload === "object" && payload !== null && "data" in payload
        ? payload.data
        : undefined;
    const content =
      typeof data === "object" &&
      data !== null &&
      "textContent" in data &&
      typeof data.textContent === "string"
        ? data.textContent
        : "";
    expect(content).not.toBe("");
    const { documentAst } = parsePlDecisionContent({
      caseNumber: "II UKN 93/00",
      ecli: undefined,
      court: "Sąd Najwyższy",
      decisionDate: undefined,
      decisionType: undefined,
      sourceUrl: undefined,
      documentUrl: undefined,
      content,
      keywords: [],
      statutes: [],
      documentId: "80119",
      scripts: { sup: "keep", sub: "unwrap-output-unchanged" },
      markup: PL_DECISION_MARKUP.COMMON_COURT,
    });
    const text = read(documentAst.blocks)
      .map((block) => block.text)
      .join("\n");
    expect(text).toContain("oddalił kasację.");
    expect(text).toContain("Uzasadnienie");
    expect(unreadRuns(read(documentAst.blocks))).toEqual([]);
  });
});

const originals = {
  cz_ns_25_cdo_803_2003: "cz-ns-25-cdo-803-2003.print.html.gz",
  cz_ns_sbirka_19679: "../../adapters/__fixtures__/cz-ns-sbirka-19679.html.gz",
  cz_plenary_pl_us_29_11: "cz-plenary-pl-us-29-11.html.gz",
  cz_uohs_2026_R0137: "../../adapters/__fixtures__/cz-uohs-2026-R0137.pdf",
  hu_bhgy_decision: "hu-bhgy-decision.rtf",
  hu_bhgy_g_41582_2011_98: "hu-bhgy-g-41582-2011-98.rtf",
  pl_courts_dump_day: "../../adapters/__fixtures__/pl-courts-dump-day.json.gz",
  sk_codes: "sk-codes.json",
  sk_us_codelist: "../../adapters/__fixtures__/sk-us-codelist.json.gz",
  sk_us_ii_us_111_2015: "sk-us-ii-us-111-2015.content.json.gz",
  sk_us_iii_us_298_2018: "sk-us-iii-us-298-2018.content.json.gz",
  sk_us_pl_us_15_98: "sk-us-pl-us-15-98.content.json.gz",
  cz_ns_29_odo_231_2002: "cz-ns-29-odo-231-2002.print.html.gz",
  cz_ns_8_tdo_245_2026: "cz-ns-8-tdo-245-2026.print.html.gz",
  cz_ns_sbirka_14095: "../../adapters/__fixtures__/cz-ns-sbirka-14095.html.gz",
  cz_nss_10_as_226_2019: "cz-nss-10-as-226-2019.html.gz",
  cz_nss_22_as_35_2026: "cz-nss-22-as-35-2026.html.gz",
  cz_nss_5_as_1_2011: "cz-nss-5-as-1-2011.html.gz",
  cz_nss_9_as_264_2020_51: "cz-nss-9-as-264-2020-51.html.gz",
  pl_kio_content_9302: "pl-kio-content-9302.html.gz",
  pl_tk_case_k_2_26: "pl-tk-case-k-2-26.html.gz",
  sk_courts_2t_103_2020: "sk-courts-2t-103-2020.pdf",
  sk_us_i_us_618_2026: "sk-us-i-us-618-2026.content.json.gz",
  sk_us_iii_us_5_2019: "sk-us-iii-us-5-2019.content.json.gz",
  sk_us_pl_us_10_2014: "sk-us-pl-us-10-2014.content.json.gz",
  sk_us_pl_us_1_2021: "sk-us-pl-us-1-2021.content.json.gz",
  statutes: new URL(
    "../../../apps/api/src/handlers/legislation/fixtures/statute-recall/documents.json",
    import.meta.url,
  ).href,
  uoou_sk_annual_report_2025: new URL(
    "../../../apps/api/src/handlers/soft-law/adapters/__fixtures__/uoou-sk-annual-report-2025.pdf.gz",
    import.meta.url,
  ).href,
} as const satisfies Record<keyof typeof COURT_WORDS, string>;

test("the Czech plenary decision prints vyhovuje as one word", async () => {
  const $ = load(await textOf("cz-plenary-pl-us-18-15.html.gz"));
  expect(/(?<!\p{L})vyhovuje(?!\p{L})/iu.test($(".DocContent").text())).toBe(
    true,
  );
});

// Inspect the publisher's text nodes separately. Concatenating adjacent
// elements could manufacture a word neither of them actually prints.
const printedText = (markup: string) => {
  const $ = load(markup);
  $("script, style, noscript, template").remove();
  return $("*")
    .contents()
    .toArray()
    .flatMap((node) => (isText(node) ? [node.data] : []));
};

const originalText = async (file: string) => {
  if (file.endsWith(".rtf") || file.endsWith(".docx")) {
    const bytes = await bytesOf(file);
    const document = file.endsWith(".rtf")
      ? readRtf(bytes)
      : await parseDocx(bytes.slice().buffer, {
          detectVariables: false,
          preloadFonts: false,
        });
    return document.package.document.content.flatMap((block) =>
      block.type === "paragraph"
        ? block.content.flatMap((run) =>
            run.type === "run"
              ? run.content.flatMap((item) =>
                  item.type === "text" ? [item.text] : [],
                )
              : [],
          )
        : [],
    );
  }
  if (file.includes(".pdf")) {
    initSync({ module: await Bun.file(enginePath).arrayBuffer() });
    using pdf = new PdfDocument(await bytesOf(file));
    return Array.from({ length: pdf.pageCount }, (_, index) => {
      using page = pdf.styledPage(index);
      return page.text;
    });
  }
  const text = await textOf(file);
  if (file.endsWith(".content.json.gz")) {
    const { content } = v.parse(
      v.object({ content: v.string() }),
      JSON.parse(text),
    );
    return printedText(Buffer.from(content, "base64").toString("utf-8"));
  }
  if (file.endsWith("sk-us-codelist.json.gz")) {
    const { codelist } = v.parse(
      v.object({ codelist: v.record(v.string(), v.array(v.string())) }),
      JSON.parse(text),
    );
    return Object.values(codelist).flat();
  }
  if (file.endsWith("pl-courts-dump-day.json.gz")) {
    const { items } = v.parse(
      v.object({ items: v.array(v.object({ textContent: v.string() })) }),
      JSON.parse(text),
    );
    return items.flatMap(({ textContent }) => printedText(textContent));
  }
  if (file === originals.sk_codes) {
    return v
      .parse(
        v.array(
          v.object({
            act: v.pipe(
              v.string(),
              v.startsWith("https://www.slov-lex.sk/eli/"),
            ),
            provision: v.string(),
            sentence: v.string(),
          }),
        ),
        JSON.parse(text),
      )
      .map(({ sentence }) => sentence);
  }
  if (file.endsWith("documents.json")) {
    return v
      .parse(v.array(v.object({ text: v.string() })), JSON.parse(text))
      .map((item) => item.text);
  }
  return printedText(text);
};

test("every retained word is printed whole in its publisher original", async () => {
  const all = Object.values(COURT_WORDS).flatMap(courtWordsIn);
  expect(WHOLE_WORDS.size).toBeLessThanOrEqual(250);
  expect(new Set(all).size).toBe(all.length);
  const files = new Map(Object.entries(originals));
  const missing: string[] = [];
  for (const file of new Set(files.values())) {
    // db-await-in-loop: decode one publisher file at a time to bound memory.
    const fragments = await originalText(file);
    const words = new Set(
      fragments.flatMap(
        (text) => text.toLowerCase().match(/[\p{L}\p{M}]+/gu) ?? [],
      ),
    );
    for (const [group, entries] of Object.entries(COURT_WORDS)) {
      if (files.get(group) !== file) {
        continue;
      }
      for (const word of courtWordsIn(entries)) {
        expect(word).toMatch(/^\p{Ll}{4,}$/u);
        if (!words.has(word)) {
          missing.push(`${file}: ${word}`);
        }
      }
    }
  }
  expect(missing).toEqual([]);
});

// What the rule reads as several words. Every entry was looked up in its
// fixture: a new one is either a list word to drop or a rule to correct.
const REFUSED_FIXTURE_WORDS: readonly string[] = [
  // Cut short by a span boundary in cz-nss-9-as-264-2020-51.
  "stěžovatelk",
];

const readFixtureVocabulary = async (): Promise<string[]> => {
  const words = new Set<string>();
  const directories = [
    FIXTURES,
    new URL("../../adapters/__fixtures__/", FIXTURES),
  ];
  for (const directory of directories) {
    for (const file of await readdir(directory)) {
      if (!/\.(?:html|json)(?:\.gz)?$/u.test(file)) {
        continue;
      }
      // db-await-in-loop: decode one publisher file at a time to bound memory.
      const text = await textOf(new URL(file, directory).href);
      for (const [word] of text.matchAll(
        /(?<![\p{L}\p{N}])\p{Ll}{5,20}(?![\p{L}\p{N}])/gu,
      )) {
        words.add(word);
      }
    }
  }
  return [...words].toSorted();
};

let fixtureVocabulary: Promise<string[]> | undefined;
const VOCABULARY_PARTS = 6;

test.each(Array.from({ length: VOCABULARY_PARTS }, (_, part) => part))(
  "the fixture vocabulary reads whole in every surrounding (part %d)",
  async (part) => {
    fixtureVocabulary ??= readFixtureVocabulary();
    const vocabulary = await fixtureVocabulary;
    expect(vocabulary.length).toBeGreaterThan(10_000);
    const words = vocabulary.filter(
      (_, index) => index % VOCABULARY_PARTS === part,
    );
    const refused = words.filter((word) => {
      const letters = Array.from(word).join(" ");
      return [
        `Text ${letters} text`,
        `Text  ${letters}  text`,
        letters,
        `Text ${letters} ho v texte`,
      ].some(
        (printed) =>
          collapseSpacedLetters(printed) !== publishedSpacing(printed),
      );
    });
    expect(refused).toEqual(
      REFUSED_FIXTURE_WORDS.filter((word) => words.includes(word)),
    );
  },
);

test("every refused word is still in the fixture vocabulary", async () => {
  fixtureVocabulary ??= readFixtureVocabulary();
  const vocabulary = await fixtureVocabulary;
  for (const word of REFUSED_FIXTURE_WORDS) {
    expect(vocabulary).toContain(word);
  }
});
