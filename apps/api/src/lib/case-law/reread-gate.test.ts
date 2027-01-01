import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { encodeSourceRawEnvelope } from "@stll/case-law-ingestion-core/ingestion-types";
import type {
  Block,
  HeadingBlock,
  ParagraphBlock,
  TableBlock,
} from "@stll/legal-ast/document-ast";
import { assertProperty } from "@stll/property-testing";

import {
  absentDecisionTextFields,
  presentTextField,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import {
  evaluateRereadGate,
  type EvaluateRereadGateInput,
  type RereadGateNewDoc,
} from "@/api/lib/case-law/reread-gate";

const text = (value: string) => ({ type: "text", text: value }) as const;
const paragraph = (plainText: string, id = "p"): ParagraphBlock => ({
  type: "paragraph",
  id,
  anchorId: id,
  plainText,
  inlines: [text(plainText)],
});
const heading = (plainText: string, id = "h"): HeadingBlock => ({
  type: "heading",
  level: 2,
  id,
  anchorId: id,
  plainText,
  inlines: [text(plainText)],
});
const table = (rows: string[][], id = "t"): TableBlock => ({
  type: "table",
  id,
  anchorId: id,
  rows: rows.map((row) =>
    row.map((plainText) => ({ plainText, inlines: [text(plainText)] })),
  ),
  plainText: rows.map((row) => row.join("\t")).join("\n"),
});
const page = (body: string, rows = "") =>
  `<html><body><table id="box-table-a"><tr><td>Soud:</td><td>Nejvyšší soud</td></tr>${rows}</table>${body}</body></html>`;
const bytes = (value: string) => new TextEncoder().encode(value);

const pair = (body: string, blocks: Block[]): EvaluateRereadGateInput => {
  const identity = {
    caseNumber: "4 Cdo 233/2021",
    court: "Nejvyšší soud",
    decisionDate: "2021-06-15",
    ecli: "ECLI:CZ:NS:2021:4.CDO.233.2021.1",
    judge: null,
    sourceDocumentId: "DOC-1",
    decisionType: "usnesení",
    courtId: null,
    country: "CZE",
    language: "cs",
    caseNumberType: "docket",
    sheetNumber: null,
  };
  const rawKey = "case-law/raw/src/documents/doc/payloads/p1";
  const metadata = { appeal: { deadline: 5, terms: ["den"] }, category: null };
  return {
    source: "cz-ns",
    rawKey,
    rawBytes: bytes(page(body)),
    oldRow: {
      ...identity,
      id: "019dcda4-2bbf-7000-922a-4e059831e92c",
      contentHash: "old-hash",
      sourceRawS3Key: rawKey,
      textS3Key: "text",
      normalizedS3Key: "sections",
      astS3Key: "ast",
      redactedAt: null,
      withdrawnAt: null,
      retiredAt: null,
      metadata,
      blocks,
    },
    newDoc: {
      ...identity,
      contentHash: "new-hash",
      metadata: { ...metadata, edition: 2 },
      blocks,
    },
  };
};

const refuse = (
  input: EvaluateRereadGateInput,
  change: Partial<RereadGateNewDoc>,
) => {
  const newDoc = { ...input.newDoc, ...change };
  expect(newDoc).not.toEqual(input.newDoc);
  expect(evaluateRereadGate({ ...input, newDoc }).type).toBe("refuse");
};

const allow = (input: EvaluateRereadGateInput) => {
  const outcome = evaluateRereadGate(input);
  expect(outcome.type === "refuse" ? outcome.reason : outcome.type).toBe(
    "allow",
  );
};

describe("positions in the stored original", () => {
  test("case-law-reread-gate-planted-faults", async () => {
    await assertProperty(
      "case-law-reread-gate-planted-faults",
      fc.property(
        fc.integer({ min: 10, max: 9000 }),
        fc.integer({ min: 10, max: 99 }),
        fc.integer({ min: 1, max: 999 }),
        (whole, fraction, n) => {
          const line = `Soud vyhověl a přiznal ${whole},${fraction} Kč k soudu.`;
          const body = `<h2>Výrok</h2><p>${n}. ${line}</p><p>Konec</p>`;
          const title = heading("Výrok");
          const numbered = { ...paragraph(line), number: n };
          const last = paragraph("Konec", "end");
          const input = pair(body, [title, numbered, last]);
          allow(input);
          for (const damaged of [
            line.replace("vyhověl", "nevyhověl"),
            line.replace(String(whole), () => String(whole + 1)),
            line.replace(",", "."),
            line.replace("k soudu", "ksoudu"),
            line.replace("vyhověl a přiznal", "přiznal a vyhověl"),
            line.toLowerCase(),
            line.slice(1),
            line + line,
            line.replace("soudu", "sou du"),
          ]) {
            refuse(input, {
              blocks: [title, { ...paragraph(damaged), number: n }, last],
            });
          }
          for (const blocks of [
            [title, numbered],
            [title, last, numbered],
            [title, numbered, numbered, last],
            [title, { ...numbered, number: n + 1 }, last],
            [paragraph("Výrok", "h"), numbered, last],
            [title, { ...paragraph(`${line} Konec`), number: n }],
            [
              title,
              { ...paragraph("Soud"), number: n },
              paragraph(line.slice(5), "detail"),
              last,
            ],
            [title, numbered, last, paragraph("Další rozhodnutí", "appended")],
            [paragraph("Zpět", "back"), title, numbered, last],
          ]) {
            refuse(input, { blocks });
          }
        },
      ),
      { numRuns: 20 },
    );
  });

  test("case-law-reread-source-positions", async () => {
    await assertProperty(
      "case-law-reread-source-positions",
      fc.property(
        fc.integer({ min: 1, max: 9999 }),
        fc.integer({ min: 0, max: 10 }),
        (n, cut) => {
          const title = "ROZSUDEK";
          const formula = "ČESKÁ REPUBLIKA";
          const line = `Návrh ${n}`;
          const input = pair(
            `<p>${line}</p><p>${formula}<br>${title}</p><p>${n}. Plnění</p>`,
            [
              paragraph(line),
              heading(`${formula.slice(cut)} ${title}`),
              paragraph(`${n}. Plnění`, "end"),
            ],
          );
          const blocks: Block[] = [
            paragraph(line),
            { ...paragraph(formula, "state"), role: "opening-formula" },
            { ...heading(title), role: "decision-title" },
            { ...paragraph("Plnění", "end"), number: n },
          ];
          const changed = { ...input, newDoc: { ...input.newDoc, blocks } };
          const decision = evaluateRereadGate(changed);
          expect(decision.type).toBe("allow");
          if (decision.type === "allow" && cut > 0) {
            expect(decision.diffClasses).toContain("stored_text_repaired");
          }
          refuse(changed, { blocks: blocks.with(2, paragraph(title, "h")) });
          refuse(changed, { blocks: blocks.with(0, paragraph(`Návrh${n}`)) });
          const judge = "předseda senátu";
          const metadata = {
            judge,
            category: `Řada ${n}`,
            ustavniStiznost: [{ datum: { sourceValue: line } }],
          };
          const textFields = {
            ...absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
            legalSentence: presentTextField(line),
          };
          const moved = {
            ...changed,
            oldRow: {
              ...changed.oldRow,
              metadata: {
                judge: `${judge} v. r.`,
                category: `Řada  ${n}`,
                ustavniStiznost: [{ datum: line }],
                legalSentence: line,
                other: [null, ""],
              },
              judge: `${judge} v. r.`,
            },
            newDoc: {
              ...changed.newDoc,
              metadata: { ...metadata, legalSentence: line },
              judge,
              textFields,
            },
          };
          allow(moved);
          refuse(moved, { metadata });
          refuse(moved, {
            metadata: {
              ...moved.newDoc.metadata,
              ustavniStiznost: [{ datum: { sourceValue: "X" } }],
            },
          });
          refuse(moved, { judge: "soudce" });
          allow({
            ...changed,
            newDoc: { ...changed.newDoc, judge, sheetNumber: String(n) },
          });
          const joined = pair(`<p>${line}</p>`, [
            paragraph("Návrh"),
            paragraph(String(n), "n"),
          ]);
          allow({
            ...joined,
            newDoc: { ...joined.newDoc, blocks: [paragraph(line)] },
          });
        },
      ),
      { numRuns: 16 },
    );
  });
  test("case-law-reread-template-and-gaps", async () => {
    await assertProperty(
      "case-law-reread-template-and-gaps",
      fc.property(
        fc.integer({ min: 1, max: 9999 }),
        fc.constantFrom("ROZSUDEK", "USNESENÍ", "VÝROK"),
        (n, title) => {
          const body = `<p>${title.replaceAll(/.(?=.)/gu, "$& ")}</p><p>Návrh : ${n}</p>`;
          const row = (v: number) =>
            `<tr><td>Ústavní stížnost:</td><td><table><tr><td>${v}</td></tr></table></td></tr>`;
          const note: TableBlock = {
            ...table([[String(n)]]),
            role: "related-proceedings",
          };
          const blocks = [note, heading(title), paragraph(`Návrh : ${n}`)];
          const input = {
            ...pair(body, blocks),
            rawBytes: bytes(
              encodeSourceRawEnvelope({
                print: page(body, row(n)),
                detail: page(body, row(n + 1)),
              }),
            ),
          };
          allow(input);
          refuse(input, { blocks: blocks.slice(1) });
          refuse(input, { blocks: blocks.with(2, paragraph(`Návrh:${n}`)) });
          const plain = pair(`<p>${title}</p>`, [paragraph(title)]);
          const promoted = {
            ...plain,
            newDoc: { ...plain.newDoc, blocks: [heading(title)] },
          };
          allow(promoted);
          refuse(
            {
              ...promoted,
              oldRow: { ...plain.oldRow, blocks: promoted.newDoc.blocks },
            },
            { blocks: [paragraph(title)] },
          );
        },
      ),
      { numRuns: 12 },
    );
  });
  test("identical blocks and metadata are unchanged, source and all row identities are fenced", () => {
    const input = pair("<p>Order</p>", [paragraph("Order")]);
    allow(input);
    expect(
      evaluateRereadGate({
        ...input,
        newDoc: { ...input.newDoc, metadata: input.oldRow.metadata },
      }).type,
    ).toBe("unchanged");
    for (const change of [
      { caseNumber: "6 Cdo 44/2020" },
      { decisionDate: "2021-06-16" },
      { court: "Ústavní soud" },
      { courtId: "court" },
      { country: "SVK" },
      { language: "sk" },
      { decisionType: "rozsudek" },
      { sourceDocumentId: "DOC-2" },

      { caseNumberType: "reporter" },

      { ecli: null },
    ]) {
      refuse(input, change);
    }
    for (const field of ["withdrawnAt", "redactedAt", "retiredAt"]) {
      expect(
        evaluateRereadGate({
          ...input,
          oldRow: { ...input.oldRow, [field]: new Date(0) },
        }).type,
      ).toBe("refuse");
    }
    for (const field of [
      "astS3Key",
      "textS3Key",
      "normalizedS3Key",
      "sourceRawS3Key",
    ]) {
      expect(
        evaluateRereadGate({
          ...input,
          oldRow: { ...input.oldRow, [field]: null },
        }).type,
      ).toBe("refuse");
    }
    for (const metadata of [
      null,
      {},
      { appeal: { deadline: 6, terms: ["den"] } },
      { category: null, appeal: {} },
      ...[null, "", [], {}, [" "], [null]].map((terms) => ({
        category: null,
        appeal: { deadline: 5, terms },
      })),
    ]) {
      refuse(input, { metadata });
    }
    expect(evaluateRereadGate({ ...input, source: "sk-us" }).type).toBe(
      "refuse",
    );
  });

  test("the stored page and every envelope part must be accounted for", () => {
    const input = pair("<p>X</p>", [paragraph("X")]);
    const print = page("<p>X</p>");
    for (const raw of [
      print,
      JSON.stringify({ printHtml: print, webHtml: print }),
      encodeSourceRawEnvelope({ print, detail: print }),
    ]) {
      allow({ ...input, rawBytes: bytes(raw) });
    }
    const errorPage = pair("<p>Error 404</p>", [paragraph("Error 404")]);
    expect(
      evaluateRereadGate({
        ...errorPage,
        rawBytes: bytes("<body>Error 404</body>"),
      }).type,
    ).toBe("refuse");
    for (const raw of [
      page(""),
      page("<p>X</p>", "<tr><td>Order</td><td>Reject</td></tr>"),
      print.replace("<table", "<div>Reklama</div><table"),
      page("<p>X</p><footer>Copyright</footer>"),
      JSON.stringify({
        printHtml: print,
        webHtml: page("<p>Order omitted</p>"),
      }),
      encodeSourceRawEnvelope({
        print,
        detail: print,
        unknown: "Order omitted",
      }),
    ]) {
      expect(evaluateRereadGate({ ...input, rawBytes: bytes(raw) }).type).toBe(
        "refuse",
      );
    }
  });

  test("detail navigation repeats the docket and the printed judgment in place", () => {
    const input = pair("<p>Order</p>", [paragraph("Order")]);
    const print = page("<p>Order</p>");
    const docket = input.oldRow.caseNumber;
    const caption =
      "Citace rozhodnutí Nejvyššího soudu by měla obsahovat formu rozhodnutí, označení soudu, datum rozhodnutí, spisovou značku, případně údaj o uveřejnění ve Sbírce soudních rozhodnutí a stanovisek a odkaz na zdroj. Vzor: usnesení Nejvyššího soudu ze dne 11. 11. 2001, sp. zn. 21 Cdo 123/2001, uveřejněné pod č. 11/2003 Sbírky soudních rozhodnutí a stanovisek, část občanskoprávní a obchodní, dostupné na www.nsoud.cz.";
    const detail = `<html><body></form>
      <div class="frame-container list-of-judgments-detail"><div class="frame-inner">
      <div class="list-intro-heading"><h1>Rozhodnutí a stanoviska Nejvyššího soudu</h1> <a>Zpět na list</a> <a>Nové hledání</a></div>
      <div class="main_detail"><div class="table-wrapper">
      <table id="tabl">
        <tr><td>${docket}</td><td><a>citace</a> <a>citace s ECLI</a></td></tr>
        <tr><td>Soud:</td><td>Nejvyšší soud</td></tr>
        <tr><td>Spisová značka:</td><td>${docket}</td></tr>
      </table>
      <span>${caption}<span><p>Order</p></div></div></div></div></body></html>`;
    const envelope = (webHtml: string) => ({
      ...input,
      rawBytes: bytes(encodeSourceRawEnvelope({ print, detail: webHtml })),
    });
    const result = evaluateRereadGate(envelope(detail));
    expect(result.type).toBe("allow");
    expect(result.furniture).toContainEqual({
      place: "1/tabl[0]",
      characters: docket.length + "citace citace s ECLI".length,
    });
    expect(result.furniture).toContainEqual({
      place: "1/tabl+span",
      characters: caption.length,
    });
    for (const changed of [
      detail.replace(docket, "2 Cdo 441/2020"),
      detail.replace("citace s ECLI", "citace s dodatkem"),
      detail.replace("Nové hledání", "Usnesení"),
      detail.replace(caption, () => `${caption} Order`),
      detail.replace("<p>Order</p>", "<p>Other</p>"),
    ]) {
      expect(evaluateRereadGate(envelope(changed)).type).toBe("refuse");
    }
  });

  test("letter joins require attested spacing", () => {
    for (const [original, changed] of [
      ["A B C D apply", "ABCD apply"],
      ["Codes A B C apply", "Codes ABC apply"],
      ["strana A i B souhlasí", "strana AiB souhlasí"],
      ["v A", "vA"],

      ["A B  C D", "ABCD"],
      ["no&#8203;tax", "notax"],
      ["ČESKÁ REPUBLIKA OSŘ", "česká republika osř"],
      ["&amp;nbsp;", " "],
    ] as const) {
      const input = pair(`<p>${original}</p>`, [
        paragraph(
          original
            .replace("&#8203;", " ")
            .replace("&amp;", "&")
            .replaceAll(/<[^>]+>/gu, " "),
        ),
      ]);
      expect(
        evaluateRereadGate({
          ...input,
          newDoc: { ...input.newDoc, blocks: [paragraph(changed)] },
        }).type,
        original,
      ).toBe("refuse");
    }
    for (const [raw, plain] of [
      ["12 <span>:</span>", "12:"],
      ["R O Z S U D E K", "ROZSUDEK"],
      ["text  A B C D  here", "text ABCD here"],
      ["&amp;nbsp;", "&nbsp;"],
    ] as const) {
      const input = pair(`<p>${raw}</p>`, [
        paragraph(raw.replace("&amp;", "&").replaceAll(/<[^>]+>/gu, "")),
      ]);
      allow({
        ...input,
        newDoc: { ...input.newDoc, blocks: [paragraph(plain)] },
      });
    }
  });

  test("no hidden or commented text can be promoted, even when present in the bytes", () => {
    for (const hidden of [
      "<span hidden>nothing</span>",
      '<span style="display: none">nothing</span>',
      "<!--nothing-->",
    ]) {
      const input = pair(`<p>Pay ${hidden}</p>`, [paragraph("Pay")]);
      allow(input);
      refuse(input, { blocks: [paragraph("Pay nothing")] });
    }
  });

  test("numbers need their own full printed marker directly before the body", () => {
    for (const printed of [
      "12 months",
      "100 Kč splatno.",
      "1 month",
      "Order 1. Due",
    ]) {
      const input = pair(`<p>${printed}</p>`, [paragraph(printed)]);
      allow(input);
      refuse(input, { blocks: [{ ...paragraph(printed), number: 1 }] });
    }
    const input = pair("<p>12. Order</p>", [paragraph("12. Order")]);
    allow({
      ...input,
      newDoc: {
        ...input.newDoc,
        blocks: [{ ...paragraph("Order"), number: 12 }],
      },
    });
    refuse(input, { blocks: [{ ...paragraph("Order"), number: 1 }] });
  });

  test("same counts and same flattened text do not preserve paragraph, heading and line boundaries", () => {
    for (const [before, after] of [
      [
        ["Amount 12", ". 50 units"],
        ["Amount 12.", "50 units"],
      ],
      [
        ["Echo", "Echo", "End"],
        ["Echo Echo", "End", ""],
      ],
      [
        ["Claim A. Detail.", "Claim B.", "Claim C."],
        ["Claim A.", "Detail.", "Claim B. Claim C."],
      ],
    ] as const) {
      const input = pair(
        before.map((s) => `<p>${s}</p>`).join(""),
        before.map((s, i) => paragraph(s, String(i))),
      );
      allow(input);
      refuse(input, { blocks: after.map((s, i) => paragraph(s, String(i))) });
    }
    const first = heading("I.");
    const middle = paragraph("A");
    const repeated = pair("<h2>I.</h2><p>A</p><h2>I.</h2>", [
      first,
      middle,
      heading("I.", "second"),
    ]);
    allow(repeated);
    refuse(repeated, { blocks: [first, middle, paragraph("I.", "second")] });
    const line = pair("<p>Claim<br>Order</p>", [
      {
        ...paragraph("Claim\nOrder"),
        inlines: [text("Claim"), { type: "line-break" }, text("Order")],
      },
    ]);
    allow(line);
    refuse(line, { blocks: [paragraph("Claim Order")] });
    allow({
      ...line,
      newDoc: {
        ...line.newDoc,
        blocks: [paragraph("Claim"), paragraph("Order", "next")],
      },
    });
  });
  test("cell edges, row edges, and each individual body table are independently pinned", () => {
    const first = table([["red", "blue green"]]);
    const second = table([["1", "2"]], "second");
    const html =
      "<table><tr><td>red</td><td>blue green</td></tr></table><table><tr><td>1</td><td>2</td></tr></table>";
    const input = pair(html, [first, second]);
    allow(input);
    for (const blocks of [
      [table([["red blue", "green"]]), second],
      [table([["red"], ["blue green"]]), second],
      [first, paragraph("1 2")],
      [first, { ...second, role: "related-proceedings" as const }],
      [{ ...first, role: "related-proceedings" as const }, second],
      [
        table([
          ["red", "blue green"],
          ["1", "2"],
        ]),
      ],
    ]) {
      refuse(input, { blocks });
    }
    const mark = pair("<table><tr><td>Bod 1</td><td>:</td></tr></table>", [
      table([["Bod 1", ":"]]),
    ]);
    allow(mark);
    refuse(mark, { blocks: [table([["Bod 1:", ""]])] });
  });

  test("only the exact nested publisher note can carry the hidden role, once", () => {
    const body = paragraph("Order");
    const note: TableBlock = {
      ...table([["A", "B"]]),
      role: "related-proceedings",
    };
    const row =
      "<tr><td>Ústavní stížnost:</td><td><table><tr><td>A</td><td>B</td></tr></table></td></tr>";
    const input = {
      ...pair("", [note, body]),
      rawBytes: bytes(page("<p>Order</p>", row)),
    };
    const result = evaluateRereadGate(input);
    expect(result.type).toBe("allow");
    if (result.type === "allow") {
      expect(result.diffClasses).toContain("publisher_note_table");
    }
    for (const blocks of [
      [body],
      [note, note, body],
      [body, note],
      [table([["A", "B"]]), body],
      [{ ...table([["A", "C"]]), role: "related-proceedings" as const }, body],
    ]) {
      refuse(input, { blocks });
    }
  });

  test("link targets, call positions and individual footnote memberships are preserved", () => {
    const linked = (href: string): ParagraphBlock => ({
      ...paragraph("Order"),
      inlines: [{ type: "link", href, children: [text("Order")] }],
    });
    const linkInput = pair('<p><a href="#a">Order</a></p>', [linked("#a")]);
    allow(linkInput);
    refuse(linkInput, { blocks: [paragraph("Order")] });
    refuse(linkInput, { blocks: [linked("#b")] });
    refuse(pair("<p>Order</p>", [paragraph("Order")]), {
      blocks: [linked("#a")],
    });
    const call: ParagraphBlock = {
      ...paragraph("Fee1"),
      inlines: [text("Fee"), { type: "superscript", children: [text("1")] }],
    };
    const note: ParagraphBlock = {
      ...paragraph("1 waived", "n"),
      note: { type: "footnote", label: "1", noteId: "1" },
    };
    const input = pair(
      '<p>Fee<sup>1</sup></p><p role="doc-footnote" id="1">1 waived</p>',
      [call, note],
    );
    allow(input);
    refuse(input, { blocks: [paragraph("Fee1"), note] });
    refuse(input, { blocks: [call, paragraph("1 waived", "n")] });
    const second: ParagraphBlock = {
      ...paragraph("2 due", "second"),
      note: { type: "footnote", label: "2", noteId: "2" },
    };
    const repeated = pair(
      '<p>Fee<sup>1</sup></p><p role="doc-footnote" id="1">1 waived</p><p role="doc-footnote" id="2">2 due</p>',
      [call, note, second],
    );
    allow(repeated);
    refuse(repeated, { blocks: [call, note, paragraph("2 due", "second")] });
    refuse(input, {
      blocks: [
        {
          ...call,
          inlines: [
            text("Fe"),
            { type: "superscript", children: [text("e1")] },
          ],
        },
        note,
      ],
    });
  });
});

for (const mib of [1, 4]) {
  test(`checks all ${mib} MiB including the last character`, () => {
    const value = `${"a".repeat(mib * 1024 * 1024 - 1)}B`;
    const input = pair(`<p>${value}</p>`, [paragraph(value)]);
    allow(input);
    const changed = paragraph(`${value.slice(0, -1)}b`);
    expect(
      evaluateRereadGate({
        ...input,
        newDoc: { ...input.newDoc, blocks: [changed] },
      }).type,
    ).toBe("refuse");
  });
}

const check = (before: string, after: string, permitted: boolean) => {
  const input = pair(`<p>${before}</p>`, [paragraph(before)]);
  allow(input);
  const blocks = [paragraph(after)];
  if (permitted) {
    allow({ ...input, newDoc: { ...input.newDoc, blocks } });
  } else {
    refuse(input, { blocks });
  }
};

describe("source spacing", () => {
  for (const [before, after, permitted] of [
    ["12 ..34", "12..34", false],
    ["§ 1 ..2", "§ 1..2", false],
    ["21 Cdo 1375 ..98", "21 Cdo 1375..98", false],
    ['alpha ."beta"', 'alpha."beta"', false],
    ['alpha "" beta', 'alpha""beta', false],
    ["12(( 34", "12((34", false],
    ["12 34", "12\uFEFF34", false],
    ["word .", "word.", true],
    ["word ).", "word).", true],
    ["( word", "(word", true],
  ] as const) {
    test(`${before} → ${JSON.stringify(after).replaceAll("\uFEFF", "<U+FEFF>")}`, () => {
      check(before, after, permitted);
    });
  }

  test("case-law-reread-punctuation-runs", async () => {
    const closing = `.,;:!?)]}“”‘’»›"'`;
    const opening = `([{„‚“‘«‹"'`;
    const run = (chars: string) =>
      fc
        .array(fc.constantFrom(...Array.from(chars)), {
          minLength: 2,
          maxLength: 32,
        })
        .map((parts) => parts.join(""));
    await assertProperty(
      "case-law-reread-punctuation-runs",
      fc.property(
        run(closing),
        run(opening),
        run(
          Array.from(opening)
            .filter((mark) => closing.includes(mark))
            .join(""),
        ),
        (end, start, quotes) => {
          for (const marks of [end, quotes]) {
            check(`12 ${marks}34`, `12${marks}34`, false);
            check(`12 ${marks} 34`, `12${marks} 34`, true);
          }
          for (const marks of [start, quotes]) {
            check(`12${marks} 34`, `12${marks}34`, false);
            check(`12 ${marks} 34`, `12 ${marks}34`, true);
          }
          check(`12 ${quotes} 34`, `12${quotes}34`, false);
        },
      ),
      { numRuns: 20 },
    );
  });

  test("format characters retain their source positions in both text representations", () => {
    for (let code = 0; code <= 0xff_ff; code++) {
      const mark = String.fromCodePoint(code);
      if (!/\p{Cf}/u.test(mark)) {
        continue;
      }
      const value = `12${mark}34`;
      check("12 34", value, false);
      check(value, `123${mark}4`, false);
      const input = pair("<p>12 34</p>", [paragraph("12 34")]);
      refuse(input, {
        blocks: [{ ...paragraph(value), inlines: [text("12 34")] }],
      });
      refuse(input, {
        blocks: [{ ...paragraph("12 34"), inlines: [text(value)] }],
      });
    }
  });
});

describe("stored subsequence and source gaps", () => {
  test("case-law-reread-boundary-kinds", async () => {
    for (const kind of [
      "suffix",
      "replacement",
      "block join",
      "inline split",
      "decimal",
      "punctuation",
    ] as const) {
      await assertProperty(
        "case-law-reread-boundary-kinds",
        fc.property(
          fc.integer({ min: 12, max: 99 }),
          fc.integer({ min: 34, max: 99 }),
          (a, b) => {
            const left = String(a);
            const right = String(b);
            const parts = [paragraph(left), paragraph(right, "r")] as const;
            const html = `<p>${a}</p><p>${b}</p>`;
            switch (kind) {
              case "suffix":
              case "replacement": {
                const input = pair(html, [...parts]);
                const blocks =
                  kind === "suffix"
                    ? [...parts, paragraph("56", "s")]
                    : [paragraph("x"), parts[1]];
                expect(
                  evaluateRereadGate({
                    ...input,
                    oldRow: { ...input.oldRow, blocks },
                  }),
                ).toMatchObject({
                  type: "refuse",
                  reason: "stored_text_not_in_original",
                });
                break;
              }
              case "block join": {
                const input = pair(html, [paragraph(`${a} ${b}`)]);
                allow(input);
                refuse(input, { blocks: [paragraph(left + right)] });
                break;
              }
              case "inline split": {
                for (const tag of ["a", "span", "b", "i", "em", "strong"]) {
                  const input = pair(
                    `<p>${a}<${tag} href="#x">${b}</${tag}>56</p>`,
                    [paragraph(`${left + right}56`)],
                  );
                  allow(input);
                  refuse(input, { blocks: [...parts, paragraph("56", "s")] });
                  refuse(input, { blocks: [paragraph(`${a} ${b} 56`)] });
                }
                break;
              }
              case "decimal": {
                const value = `${a}.${b}`;
                refuse(pair(`<p>${value}</p>`, [paragraph(value)]), {
                  blocks: [{ ...paragraph(right), number: a }],
                });
                break;
              }
              case "punctuation": {
                for (const mark of `.,;:!?)]}“”‘’»›"'`) {
                  for (const tail of ["", " text", ")", "a", right, "/", "("]) {
                    check(
                      `${a} ${mark}${tail}`,
                      `${a}${mark}${tail}`,
                      ["", " text", ")"].includes(tail),
                    );
                  }
                }
                for (const mark of `([{„‚“‘«‹"'`) {
                  for (const head of ["", "text ", "(", "a", left, "/", ")"]) {
                    check(
                      `${head}${mark} ${b}`,
                      `${head}${mark}${b}`,
                      ["", "text ", "("].includes(head),
                    );
                  }
                }
                for (const [prefix, suffix] of [
                  ["Text", ". End"],
                  ["Text (", "End)"],
                ] as const) {
                  const breakHtml = `<p>${prefix}<br>${suffix}</p>`;
                  const blocks = [paragraph(prefix + suffix)];
                  allow(pair(breakHtml, blocks));
                  const recorded = pair(breakHtml, [
                    {
                      ...paragraph(`${prefix}\n${suffix}`),
                      inlines: [
                        text(prefix),
                        { type: "line-break" },
                        text(suffix),
                      ],
                    },
                  ]);
                  allow(recorded);
                  refuse(recorded, { blocks });
                }
                for (const quote of `"'“‘`) {
                  check(`${a} ${quote} ${b}`, `${a}${quote}${b}`, false);
                }
                check(`${a}.`, `${a} .`, false);
                check(`(${b}`, `( ${b}`, false);
                check(`§ ${a} .${b}`, `§ ${a}.${b}`, false);
                check(`21 Cdo ${a} /${b}`, `21 Cdo ${a}/${b}`, false);
                check(`Text ${a}`, `Text${a}`, false);
                check(`${a} text`, `${a}text`, false);
                check("Text word", "Textword", false);
                check(`A B C D ${a}`, `ABCD ${a}`, false);
                break;
              }
            }
          },
        ),
        { numRuns: 6 },
      );
    }
  });

  test("case-law-reread-omissions", async () => {
    await assertProperty(
      "case-law-reread-omissions",
      fc.property(
        fc.uniqueArray(fc.integer({ min: 0, max: 11 }), {
          minLength: 1,
          maxLength: 6,
        }),
        (cuts) => {
          const first = "abcdefg";
          const last = "uvwxyzš";
          const omit = (s: string, offset: number) =>
            Array.from(s)
              .filter((_, i) => !cuts.includes(offset + i))
              .join("");
          const link: ParagraphBlock = {
            ...paragraph("odkaz", "l"),
            inlines: [{ type: "link", href: "#x", children: [text("odkaz")] }],
          };
          const title = heading("Výrok");
          const line = paragraph("Soud rozhodl", "line");
          const end = paragraph(last, "end");
          const lead = paragraph(first);
          const fee = paragraph("Částka", "fee");
          const blocks = [lead, title, line, link, fee, end];
          const input = pair(
            `<p>${first}</p><p>Výrok</p><p>Soud rozhodl</p><p><a href="#x">odkaz</a></p><p>Částka</p><p>${last}</p>`,
            blocks,
          );
          const repaired = {
            ...input,
            oldRow: {
              ...input.oldRow,
              blocks: [
                paragraph(omit(first, 0)),
                title,
                line,
                link,
                fee,
                paragraph(omit(last, 7), "end"),
              ],
            },
          };
          allow(repaired);
          const numbered = { ...paragraph("Výsledek", "n"), number: 12 };
          const numberedPair = pair(
            `<p>${first}</p><p>12. Výsledek</p><p>${last}</p>`,
            [lead, numbered, end],
          );
          const numberedRepair = {
            ...numberedPair,
            oldRow: {
              ...numberedPair.oldRow,
              blocks: [
                paragraph(omit(first, 0)),
                numbered,
                paragraph(omit(last, 7), "end"),
              ],
            },
          };
          allow(numberedRepair);
          refuse(numberedRepair, {
            blocks: [lead, { ...numbered, number: 13 }, end],
          });
          const withNote = {
            ...repaired,
            rawBytes: bytes(
              page(
                `<p>${first}</p><p>Výrok</p><p>Soud rozhodl</p><p><a href="#x">odkaz</a></p><p>Částka</p><p>${last}</p><table><tr><td>12</td><td>34</td></tr></table><p role="doc-footnote" id="1">1 splatná</p><span hidden>Odklad</span>`,
              ),
            ),
          };
          const cells = table([["12", "34"]]);
          const note: ParagraphBlock = {
            ...paragraph("1 splatná", "n"),
            note: { type: "footnote", label: "1", noteId: "1" },
          };
          const extended = {
            ...withNote,
            oldRow: {
              ...repaired.oldRow,
              blocks: [...repaired.oldRow.blocks, cells, note],
            },
            newDoc: { ...input.newDoc, blocks: [...blocks, cells, note] },
          };
          allow(extended);
          refuse(extended, {
            blocks: [...blocks, table([["34", "12"]]), note],
          });
          refuse(extended, {
            blocks: [...blocks, cells, paragraph(note.plainText)],
          });
          refuse(extended, {
            blocks: [...extended.newDoc.blocks, paragraph("Odklad")],
          });
          for (const damage of [
            [paragraph(blocks.map((b) => b.plainText).join(" "))],
            blocks.with(1, paragraph(title.plainText)),
            blocks.with(3, paragraph(link.plainText)),
            blocks.toSpliced(1, 1),
            blocks.toSpliced(1, 0, title),
            blocks.with(1, line).with(2, title),
            blocks.toSpliced(3, 2, {
              ...link,
              plainText: "odkaz Částka",
              inlines: [...link.inlines, text(" Částka")],
            }),
            blocks.toSpliced(
              2,
              1,
              paragraph("So"),
              paragraph("ud rozhodl", "s"),
            ),
            blocks.toSpliced(1, 2, heading("Výrok Soud"), paragraph("rozhodl")),
            blocks.with(2, paragraph("Soudrozhodl")),
            blocks.with(2, paragraph("So ud rozhodl")),
            blocks.with(2, paragraph("soud rozhodl")),
            blocks.with(2, { ...line, number: 12 }),
            blocks.with(0, paragraph(first.slice(1))),
            blocks.with(5, paragraph(last.slice(0, -1))),
          ]) {
            refuse(repaired, { blocks: damage });
          }
        },
      ),
      { numRuns: 24, examples: [[[3, 10]], [[6]], [[0, 2, 4, 7, 9, 11]]] },
    );
  });
});
