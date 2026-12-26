import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { evaluateRereadGate } from "@/api/lib/case-law/reread-gate";
import type {
  RereadGateBlock,
  RereadGateNewDoc,
  RereadGateOldRow,
} from "@/api/lib/case-law/reread-gate";

type SampleCase = {
  readonly caseNumber: string;
  readonly court: string;
  readonly decisionDate: string;
  readonly ecli: string;
  readonly judge: string;
  readonly amountInt: number;
  readonly amountDec: number;
  readonly extraBody: string;
};

const sampleCaseArb: fc.Arbitrary<SampleCase> = fc.record({
  caseNumber: fc
    .tuple(fc.integer({ min: 1, max: 35 }), fc.integer({ min: 100, max: 4999 }))
    .map(([senate, num]) => `${senate} Cdo ${num}/2021`),
  court: fc.constant("Nejvyšší soud"),
  decisionDate: fc.constant("2021-06-15"),
  ecli: fc
    .integer({ min: 100, max: 999 })
    .map((n) => `ECLI:CZ:NS:2021:26.CDO.${n}.2021.1`),
  judge: fc.constantFrom(
    "JUDr. Pavlína Brzobohatá",
    "JUDr. Roman Fiala",
    "JUDr. Pavel Vrcha",
  ),
  amountInt: fc.integer({ min: 10, max: 950 }),
  amountDec: fc.integer({ min: 10, max: 99 }),
  extraBody: fc.constantFrom(
    "Dovolání je přípustné a důvodné podle občanského soudního řádu.",
    "Odvolací soud správně posoudil otázku promlčení nároku.",
    "Soud prvního stupně dostatečně zjistil skutkový stav věci.",
  ),
});

const buildEnvelopeHtml = (
  c: SampleCase,
  opts?: { readonly extraBeforeTable?: string; readonly bodyFooter?: string },
): Uint8Array => {
  const printHtml = [
    "<!DOCTYPE HTML><html><head><title>Judikát</title></head><body>",
    "<style>.tlacitko{visibility:hidden}</style>",
    '<div class="tlacitko"><input type="button" value="Zpět"></div>',
    opts?.extraBeforeTable ?? "",
    '<table id="box-table-a">',
    `<tr><td>Soud:</td><td>${c.court}</td></tr>`,
    `<tr><td>Datum rozhodnutí:</td><td>06/15/2021</td></tr>`,
    `<tr><td>Spisová značka:</td><td>${c.caseNumber}</td></tr>`,
    `<tr><td>ECLI:</td><td>${c.ecli}</td></tr>`,
    "<tr><td>Typ rozhodnutí:</td><td>USNESENÍ</td></tr>",
    "</table>",
    "<p>ČESKÁ REPUBLIKA</p>",
    "<p>U S N E S E N Í</p>",
    `<p>1. Nejvyšší soud vyhověl dovolání a přiznal částku ${c.amountInt},${c.amountDec} Kč k soudu prvního stupně.</p>`,
    `<p>2. ${c.extraBody}</p>`,
    `<p>${c.judge}</p>`,
    opts?.bodyFooter ?? "",
    "</body></html>",
  ].join("\n");
  return new TextEncoder().encode(JSON.stringify({ printHtml, webHtml: "" }));
};

const buildCleanBlocks = (c: SampleCase): RereadGateBlock[] => [
  { type: "heading", role: "heading", text: "ČESKÁ REPUBLIKA" },
  { type: "heading", role: "heading", text: "USNESENÍ" },
  {
    type: "paragraph",
    number: "1.",
    text: `Nejvyšší soud vyhověl dovolání a přiznal částku ${c.amountInt},${c.amountDec} Kč k soudu prvního stupně.`,
  },
  { type: "paragraph", number: "2.", text: c.extraBody },
  { type: "paragraph", text: c.judge },
];

const buildPair = (
  c: SampleCase,
  oldBlocks: readonly RereadGateBlock[],
  newBlocks: readonly RereadGateBlock[],
  overrides?: {
    readonly oldRow?: Partial<RereadGateOldRow>;
    readonly newDoc?: Partial<RereadGateNewDoc>;
  },
): { readonly oldRow: RereadGateOldRow; readonly newDoc: RereadGateNewDoc } => {
  const oldRow: RereadGateOldRow = {
    id: "019dcda4-2bbf-7000-922a-4e059831e92c",
    contentHash: "old-hash",
    sourceRawS3Key: "case-law/raw/src/documents/doc/payloads/p1",
    textS3Key: "legal-corpus/case-law/text/019dcda4.txt",
    normalizedS3Key: "legal-corpus/case-law/sections/019dcda4.json",
    astS3Key: "legal-corpus/case-law/ast/019dcda4.zst",
    caseNumber: c.caseNumber,
    court: c.court,
    decisionDate: c.decisionDate,
    ecli: c.ecli,
    sourceDocumentId: "DOC-1",
    decisionType: "usnesení",
    judge: c.judge,
    metadata: { category: "B", keywords: ["Dovolání"] },
    redactedAt: null,
    withdrawnAt: null,
    retiredAt: null,
    blocks: oldBlocks,
    ...overrides?.oldRow,
  };
  const newDoc: RereadGateNewDoc = {
    contentHash: "new-hash",
    caseNumber: c.caseNumber,
    court: c.court,
    decisionDate: c.decisionDate,
    ecli: c.ecli,
    sourceDocumentId: "DOC-1",
    decisionType: "usnesení",
    judge: c.judge,
    metadata: { category: "B", keywords: ["Dovolání"] },
    blocks: newBlocks,
    ...overrides?.newDoc,
  };
  return { oldRow, newDoc };
};

describe("case-law original-faithfulness reread gate", () => {
  test("planted faults across all 11 fault classes are refused on every generated case", () => {
    assertProperty(
      "case-law-reread-gate-planted-faults",
      fc.property(sampleCaseArb, (c) => {
        const rawBytes = buildEnvelopeHtml(c);
        const clean = buildCleanBlocks(c);
        const rawKey = "case-law/raw/src/documents/doc/payloads/p1";

        const assertRefused = (
          mutatedNew: readonly RereadGateBlock[],
          opts?: {
            readonly raw?: Uint8Array;
            readonly newDocOverrides?: Partial<RereadGateNewDoc>;
          },
        ) => {
          const { oldRow, newDoc } = buildPair(c, clean, mutatedNew, {
            ...(opts?.newDocOverrides === undefined
              ? {}
              : { newDoc: opts.newDocOverrides }),
          });
          const res = evaluateRereadGate({
            rawKey,
            rawBytes: opts?.raw ?? rawBytes,
            oldRow,
            newDoc,
          });
          expect(res.type).toBe("refuse");
        };

        // 1. Negation flipped ("vyhověl" -> "nevyhověl").
        assertRefused(
          clean.map((b, i) =>
            i === 2
              ? { ...b, text: b.text.replace("vyhověl", "nevyhověl") }
              : b,
          ),
        );

        // 2. Digit changed.
        assertRefused(
          clean.map((b, i) =>
            i === 2
              ? {
                  ...b,
                  text: b.text.replace(
                    `${c.amountInt},`,
                    () => `${c.amountInt + 1},`,
                  ),
                }
              : b,
          ),
        );

        // 3. Decimal comma altered ("," -> ".").
        assertRefused(
          clean.map((b, i) =>
            i === 2
              ? {
                  ...b,
                  text: b.text.replace(
                    `${c.amountInt},${c.amountDec}`,
                    () => `${c.amountInt}.${c.amountDec}`,
                  ),
                }
              : b,
          ),
        );

        // 4. Joined word ("k soudu" -> "ksoudu").
        assertRefused(
          clean.map((b, i) =>
            i === 2 ? { ...b, text: b.text.replace("k soudu", "ksoudu") } : b,
          ),
        );

        // 5. Word moved ("dovolání a přiznal" -> "přiznal a dovolání").
        assertRefused(
          clean.map((b, i) =>
            i === 2
              ? {
                  ...b,
                  text: b.text.replace(
                    "dovolání a přiznal",
                    "přiznal a dovolání",
                  ),
                }
              : b,
          ),
        );

        // 6. Paragraph flattened (two paragraphs merged into one).
        assertRefused([
          clean[0]!,
          clean[1]!,
          {
            type: "paragraph",
            number: "1.",
            text: `${clean[2]!.text} 2. ${clean[3]!.text}`,
          },
          clean[4]!,
        ]);

        // 7. Heading lost (downgraded to paragraph).
        assertRefused(
          clean.map((b, i) =>
            i === 1 ? { ...b, type: "paragraph", role: null } : b,
          ),
        );

        // 8. Second decision appended.
        assertRefused([
          ...clean,
          { type: "paragraph", text: "Další rozhodnutí jiného soudu." },
        ]);

        // 9a. Page furniture leaked into new body ("Zpět").
        assertRefused([{ type: "paragraph", text: "Zpět" }, ...clean]);

        // 9b. Unknown page furniture before table#box-table-a in original.
        assertRefused(clean, {
          raw: buildEnvelopeHtml(c, {
            extraBeforeTable: '<div class="unknown-banner">Reklama</div>',
          }),
        });

        // 9c. Forbidden furniture tag inside judgment body.
        assertRefused(clean, {
          raw: buildEnvelopeHtml(c, {
            bodyFooter: "<footer>Copyright</footer>",
          }),
        });

        // 10. Metadata key lost.
        assertRefused(clean, {
          newDocOverrides: { metadata: { category: "B" } },
        });

        // 11. Judge replaced with another judge not in the original.
        assertRefused(clean, {
          newDocOverrides: { judge: "JUDr. Neexistující Soudce" },
        });
      }),
      { numRuns: 20 },
    );
  });

  test("allows honest fixes attested by the original and marks identical runs unchanged", () => {
    const c: SampleCase = {
      caseNumber: "26 Cdo 1980/2021",
      court: "Nejvyšší soud",
      decisionDate: "2021-06-15",
      ecli: "ECLI:CZ:NS:2021:26.CDO.198.2021.1",
      judge: "JUDr. Pavlína Brzobohatá",
      amountInt: 120,
      amountDec: 50,
      extraBody:
        "Dovolání je přípustné a důvodné podle občanského soudního řádu.",
    };
    const rawBytes = buildEnvelopeHtml(c);
    const clean = buildCleanBlocks(c);
    const rawKey = "case-law/raw/src/documents/doc/payloads/p1";

    // Identical -> unchanged.
    const same = buildPair(c, clean, clean);
    expect(evaluateRereadGate({ rawKey, rawBytes, ...same }).type).toBe(
      "unchanged",
    );

    // Honest fix: lost leading "ČESKÁ " restored.
    const lostLead = clean.map((b, i) =>
      i === 0 ? { ...b, text: "REPUBLIKA" } : b,
    );
    const resLead = evaluateRereadGate({
      rawKey,
      rawBytes,
      ...buildPair(c, lostLead, clean),
    });
    expect(resLead.type).toBe("allow");
    if (resLead.type === "allow") {
      expect(resLead.diffClasses).toContain("lost_leading_letter_restored");
    }

    // Honest fix: joined words "ksoudu" -> "k soudu" split + judge filled from original.
    const joined = clean.map((b, i) =>
      i === 2 ? { ...b, text: b.text.replace("k soudu", "ksoudu") } : b,
    );
    const resSplit = evaluateRereadGate({
      rawKey,
      rawBytes,
      ...buildPair(c, joined, clean, { oldRow: { judge: null } }),
    });
    expect(resSplit.type).toBe("allow");
    if (resSplit.type === "allow") {
      expect(resSplit.diffClasses).toContain("joined_words_split");
      expect(resSplit.diffClasses).toContain("judge_field_cleaned");
    }
  });
});
