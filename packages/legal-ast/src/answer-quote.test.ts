import { describe, expect, test } from "bun:test";

import {
  answerQuoteKey,
  locateQuoteInBlocks,
  quotePieces,
} from "./answer-quote";
import type { Block } from "./document-ast";
import type { Inline } from "./inline";

// Paragraphs of the Constitutional Court's III. ÚS 2429/24 (public court
// data, verbatim), and the quotations a recorded answer made from them. The
// court writes straight quotes where the answer used „…", and keeps its own
// typo ("občanského soudu řádu"): both must still count as the court's words.
const BOD_15 = `Právo na dovolání sice není ústavně zaručené, pokud je ale institut dovolání zakotven, nemůže být rozhodování o něm vyňato z ústavněprávního rámce, a to zejména co se týče práva na přístup k soudu [srov. nález ze dne 31. 10. 2023 sp. zn. III. ÚS 647/23 (N 153/120 SbNU 215) bod 27], kam spadá i posuzování subjektivní přípustnosti dovolání. Zda tedy bude dovolání posouzeno jako subjektivně přípustné či nepřípustné, se přímo dotýká ústavně zaručeného práva na přístup k soudu podle čl. 36 odst. 1 Listiny.`;
const BOD_16 = `K podání dovolání je aktivně legitimován účastník odvolacího řízení, kterému bylo alespoň zčásti nevyhověno rozhodnutím odvolacího soudu. Je-li dovolání podáno někým, kdo k dovolání není oprávněn, dovolací soud jej odmítne [§ 243c odst. 3 věta první ve spojení s § 218 písm. b) o. s. ř.]. O odmítnutí dovolání, které bylo podáno někým, kdo k dovolání není oprávněn, může rozhodnout předseda senátu dovolacího soudu nebo pověřený člen senátu (§ 243f odst. 2 o. s. ř.). Toto ustanovení upravuje i další případy, v nichž může o odmítnutí dovolání a zastavení dovolacího řízení rozhodnout samosoudce. Jeho smysl spočívá v "odbřemenění" senátu Nejvyššího soudu tam, kde podmínky pro meritorní projednání dovolání zcela jednoznačně nejsou dány. Tyto případy představují jakousi "justiční malou násobilku", zpravidla nevyžadující interpretaci práva soudem, nýbrž postačuje zcela prostá aplikace zákonných ustanovení, obsahujících podmínky řízení. Obecným pravidlem je ale rozhodování senátní (§ 36c a § 36d odst. 1 o. s. ř.), rozhodování samosoudcovské představuje výjimku z tohoto pravidla jen tam, kde to zákon výslovně připouští [srov. nález Ústavního soudu ze dne 11. 10. 2016 sp. zn. II. ÚS 849/16 (N 188/83 SbNU 81), body 32 a 36]. K přijetí usnesení o odmítnutí dovolání z důvodu, že dovolání není podle § 237 přípustné, je navíc třeba souhlasu všech členů senátu [§ 243c odst. 2 o. s. ř.].`;
const BOD_22 = `V důsledku nesprávného posouzení aktivní legitimace k podání dovolání Nejvyšší soud současně porušil i zákonná pravidla upravující obsazení soudu při rozhodování o dovolání. Rozhodování samosoudcem lze akceptovat pouze tam, kde podmínky pro meritorní projednání dovolání zcela jednoznačně nejsou dány. Posouzení přípustnosti dovolání podle § 237 o. s. ř. však představuje situaci kvalitativně odlišnou. Takové posouzení nelze redukovat na pouhé formální ověření procesních podmínek, nýbrž jde o jádro dovolacího přezkumu. Právě z tohoto důvodu občanský soudní řád vyžaduje, aby k přijetí usnesení o odmítnutí dovolání pro nepřípustnost podle § 237 o. s. ř. došlo se souhlasem všech členů senátu.`;
const BOD_24 = `Ústavní soud uzavírá, že došlo-li v posuzovaném případě k odmítnutí dovolání proto, že dovolání bylo podáno někým, kdo k dovolání není oprávněn, ačkoli měla být posuzována jeho přípustnost podle § 237 o. s. ř., došlo usnesením Nejvyššího soudu ze dne 6. srpna 2024 č. j. 27 Cdo 541/2024-681 k porušení práva stěžovatelky na přístup k soudu podle čl. 36 odst. 1 Listiny. Nejvyšší soud o dovolání stěžovatelky v důsledku tohoto postupu rozhodoval také v nesprávném složení, neboť o odmítnutí dovolání rozhodl předseda senátu podle ustanovení § 243f odst. 2 občanského soudu řádu, ačkoliv o přípustnosti dovolání měl rozhodovat v souladu s § 243c odst. 2 občanského soudního řádu tříčlenný senát. Tímto postupem bylo porušeno rovněž právo stěžovatelky na zákonného soudce podle čl. 38 odst. 1 Listiny.`;

const paragraph = (anchorId: string, number: number, text: string) =>
  ({
    anchorId,
    id: anchorId,
    inlines: [{ text, type: "text" }],
    number,
    plainText: text,
    type: "paragraph",
  }) satisfies Block;

const table = (anchorId: string, text: string) =>
  ({
    anchorId,
    id: anchorId,
    plainText: text,
    rows: [],
    type: "table",
  }) satisfies Block;

const DECISION_BLOCKS = [
  {
    anchorId: "h-5",
    id: "h-5",
    inlines: [{ text: "V. a)", type: "text" }],
    plainText: "V. a)",
    level: 2,
    type: "heading",
  },
  paragraph("p-27", 15, BOD_15),
  paragraph("p-28", 16, BOD_16),
  paragraph("p-36", 22, BOD_22),
  paragraph("p-39", 24, BOD_24),
] satisfies Block[];

const RECORDED_QUOTES = [
  [
    `„Je-li dovolání podáno někým, kdo k dovolání není oprávněn, dovolací soud jej odmítne [§ 243c odst. 3 věta první ve spojení s § 218 písm. b) o. s. ř.]. O odmítnutí dovolání, které bylo podáno někým, kdo k dovolání není oprávněn, může rozhodnout předseda senátu dovolacího soudu nebo pověřený člen senátu (§ 243f odst. 2 o. s. ř.). Toto ustanovení upravuje i další případy, v nichž může o odmítnutí dovolání a zastavení dovolacího řízení rozhodnout samosoudce. Jeho smysl spočívá v „odbřemenění" senátu Nejvyššího soudu tam, kde podmínky pro meritorní projednání dovolání zcela jednoznačně nejsou dány. Tyto případy představují jakousi „justiční malou násobilku", zpravidla nevyžadující interpretaci práva soudem, nýbrž postačuje zcela prostá aplikace zákonných ustanovení, obsahujících podmínky řízení. Obecným pravidlem je ale rozhodování senátní (§ 36c a § 36d odst. 1 o. s. ř.), rozhodování samosoudcovské představuje výjimku z tohoto pravidla jen tam, kde to zákon výslovně připouští [srov. nález Ústavního soudu ze dne 11. 10. 2016 sp. zn. II. ÚS 849/16 (N 188/83 SbNU 81), body 32 a 36]. K přijetí usnesení o odmítnutí dovolání z důvodu, že dovolání není podle § 237 přípustné, je navíc třeba souhlasu všech členů senátu [§ 243c odst. 2 o. s. ř.]."`,
    "p-28",
    16,
  ],
  [
    `„Rozhodování samosoudcem lze akceptovat pouze tam, kde podmínky pro meritorní projednání dovolání zcela jednoznačně nejsou dány. Posouzení přípustnosti dovolání podle § 237 o. s. ř. však představuje situaci kvalitativně odlišnou. Takové posouzení nelze redukovat na pouhé formální ověření procesních podmínek, nýbrž jde o jádro dovolacího přezkumu."`,
    "p-36",
    22,
  ],
  [
    `„Právo na dovolání sice není ústavně zaručené, pokud je ale institut dovolání zakotven, nemůže být rozhodování o něm vyňato z ústavněprávního rámce, a to zejména co se týče práva na přístup k soudu […], kam spadá i posuzování subjektivní přípustnosti dovolání."`,
    "p-27",
    15,
  ],
  [
    `„Nejvyšší soud o dovolání stěžovatelky v důsledku tohoto postupu rozhodoval také v nesprávném složení, neboť o odmítnutí dovolání rozhodl předseda senátu podle ustanovení § 243f odst. 2 občanského soudu řádu, ačkoliv o přípustnosti dovolání měl rozhodovat v souladu s § 243c odst. 2 občanského soudního řádu tříčlenný senát. Tímto postupem bylo porušeno rovněž právo stěžovatelky na zákonného soudce podle čl. 38 odst. 1 Listiny."`,
    "p-39",
    24,
  ],
] as const;

describe("a quotation located in the decision", () => {
  test("each recorded quotation is the court's text, in its numbered paragraph", () => {
    for (const [quote, anchorId, number] of RECORDED_QUOTES) {
      expect(locateQuoteInBlocks(quote, DECISION_BLOCKS)).toEqual({
        anchorId,
        paragraph: number,
      });
    }
  });

  test("a quotation running on into the next paragraph is located at its first", () => {
    const quote = `„${BOD_15.slice(-60)} ${BOD_16.slice(0, 60)}“`;
    expect(locateQuoteInBlocks(quote, DECISION_BLOCKS)).toEqual({
      anchorId: "p-27",
      paragraph: 15,
    });
  });

  test("a skipped block is a barrier unless the quotation marks an elision", () => {
    const opening = "The court considered the complete record";
    const conclusion = "and dismissed the application on the merits.";
    const blocks = [
      paragraph("before-table", 1, opening),
      table("findings-table", "Findings omitted from the rendered quotation"),
      paragraph("after-table", 2, conclusion),
    ];

    expect(locateQuoteInBlocks(`${opening} ${conclusion}`, blocks)).toBeNull();
    expect(locateQuoteInBlocks(`${opening} […] ${conclusion}`, blocks)).toEqual(
      { anchorId: "before-table", paragraph: 1 },
    );
    expect(
      locateQuoteInBlocks("considered the complete record", blocks),
    ).toEqual({ anchorId: "before-table", paragraph: 1 });
  });

  test("one changed word is a misquote, not a match", () => {
    const [quote] = RECORDED_QUOTES[0];
    const misquote = quote.replace("jej odmítne", "jej zamítne");
    expect(misquote).not.toBe(quote);
    expect(locateQuoteInBlocks(misquote, DECISION_BLOCKS)).toBeNull();
  });

  test("elided pieces must follow the court's order", () => {
    const opening = BOD_22.slice(0, 80);
    const later = BOD_22.slice(300, 380);
    expect(
      locateQuoteInBlocks(`„${opening} […] ${later}“`, DECISION_BLOCKS),
    ).toEqual({ anchorId: "p-36", paragraph: 22 });
    expect(
      locateQuoteInBlocks(`„${later} […] ${opening}“`, DECISION_BLOCKS),
    ).toBeNull();
  });

  const raised = (index: Inline) =>
    [
      {
        ...paragraph("p-1", 1, ""),
        inlines: [
          { type: "text", text: "Zgodnie z art. 505" },
          index,
          { type: "text", text: " k.p.c. apelację można oprzeć na zarzutach." },
        ],
      },
    ] satisfies Block[];
  const RAISED = [
    { type: "superscript", children: [{ type: "text", text: "9" }] },
    { type: "text", text: "⁹" },
  ] satisfies Inline[];

  test("a raised index is quoted with a caret or a raised sign, never as plain digits", () => {
    const quoteOf = (index: string) =>
      `„art. 505${index} k.p.c. apelację można oprzeć“`;
    for (const index of RAISED) {
      const blocks = raised(index);
      for (const sign of ["^9", "⁹"]) {
        expect(locateQuoteInBlocks(quoteOf(sign), blocks)).toEqual({
          anchorId: "p-1",
          paragraph: 1,
        });
      }
      for (const wrong of ["9", "", "^8", "⁸", "^99"]) {
        expect(locateQuoteInBlocks(quoteOf(wrong), blocks)).toBeNull();
      }
    }
    for (const quote of ["^9", "⁹", "", "^", "⁹9"]) {
      expect(
        locateQuoteInBlocks(`Zgodnie z przepisem art. 505${quote}`, [
          paragraph("p-1", 1, "Zgodnie z przepisem art. 505⁹⁹ k.p.c."),
        ]),
      ).toBeNull();
    }
    const plain = [
      paragraph("p-1", 1, "art. 5059 k.p.c. apelację można oprzeć"),
    ];
    expect(locateQuoteInBlocks(quoteOf("9"), plain)).not.toBeNull();
    expect(locateQuoteInBlocks(quoteOf("^9"), plain)).toBeNull();
  });

  test("a letter-spaced word is quoted as printed or as the joined word", () => {
    const blocks = [
      paragraph("p-1", 1, "Súd konanie z a s t a v u j e podľa zákona."),
    ];
    for (const word of ["z a s t a v u j e", "zastavuje"]) {
      expect(
        locateQuoteInBlocks(`Súd konanie ${word} podľa zákona.`, blocks),
      ).toEqual({ anchorId: "p-1", paragraph: 1 });
    }
  });

  test("a short quotation proves nothing and stays unverified", () => {
    expect(locateQuoteInBlocks("„dovolací soud“", DECISION_BLOCKS)).toBeNull();
  });
});

describe("quotation pieces", () => {
  test("drop the wrapping marks and split at elisions", () => {
    expect(quotePieces("„první část […] druhá část“")).toEqual([
      "první část",
      "druhá část",
    ]);
    expect(quotePieces('"jediná část…"')).toEqual(["jediná část"]);
  });
});

describe("quotation key", () => {
  test("ignores spacing, quote marks and elision marks, never words", () => {
    const key = answerQuoteKey("„první část […] druhá část“");
    expect(answerQuoteKey('"první  část … druhá\nčást"')).toBe(key);
    expect(answerQuoteKey("„první část druhá část“")).toBe(key);
    expect(answerQuoteKey("„první část […] třetí část“")).not.toBe(key);
  });
});

test("an answer locates a quotation of the stored reading", () => {
  const plainText = "Súd jepovinný rozhodnúť o návrhu.";
  const block = {
    ...paragraph("p", 1, "Súd j e p o v i n n ý rozhodnúť o návrhu."),
    plainText,
  };
  expect(locateQuoteInBlocks(plainText, [block])).toEqual({
    anchorId: "p",
    paragraph: 1,
  });
});

test("a signed power in a quoted paragraph uses its projected spelling", () => {
  const prefix = "The measured activity was 10";
  const block = paragraph("p-1", 1, `${prefix}−2 Bq.`);
  expect(
    locateQuoteInBlocks(`${prefix}^-2 Bq.`, [
      {
        ...block,
        inlines: [
          { type: "text", text: prefix },
          { type: "superscript", children: [{ type: "text", text: "−2" }] },
          { type: "text", text: " Bq." },
        ],
      },
    ]),
  ).toEqual({ anchorId: "p-1", paragraph: 1 });
});

test("a power the court printed in raised glyphs is quoted in every spelling", () => {
  const passage = (power: string) =>
    `the permeability shall not exceed 1·${power} m/s in any layer`;
  const printed = paragraph("p-1", 1, passage("10⁻⁷"));
  for (const power of ["10⁻⁷", "10^-7", "10^−7"]) {
    expect(locateQuoteInBlocks(passage(power), [printed])).toEqual({
      anchorId: "p-1",
      paragraph: 1,
    });
  }
  for (const power of ["10-7", "10^7", "107"]) {
    expect(locateQuoteInBlocks(passage(power), [printed])).toBeNull();
  }
});
