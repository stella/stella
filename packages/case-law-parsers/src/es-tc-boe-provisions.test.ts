import { expect, test } from "bun:test";
import * as fc from "fast-check";
import * as v from "valibot";

import {
  provisionCitationSchema,
  provisionCitationText,
} from "@stll/api-contract/provision-citation";
import { assertProperty } from "@stll/property-testing";

import { parseEsTcBoeDetail } from "./es-tc-boe";
import { readBoeProvisions } from "./es-tc-boe-provisions";

const offsets = (text: string, start = 0) => ({
  start,
  end: start + text.length,
});

test("each article retains its shared printed citation and instrument", () => {
  const printed = [
    "arts. 14 y 24 CE",
    "artículos 2, 3.1 y 5 bis de la Ley Orgánica 2/1979",
    "Ley 7/2020",
  ] as const;
  const { provisionCitations, provisionMentions } = readBoeProvisions(
    printed.join("; "),
  );
  expect(provisionCitations).toEqual(
    printed.map((text) => ({ type: "parsed", text })),
  );
  expect(provisionMentions).toEqual([
    { type: "article", ...offsets(printed[0]), article: "14", work: "CE" },
    { type: "article", ...offsets(printed[0]), article: "24", work: "CE" },
    ...["2", "3.1", "5 bis"].map((article) => ({
      type: "article" as const,
      ...offsets(printed[1], printed[0].length + 2),
      article,
      work: "Ley Orgánica 2/1979",
    })),
    {
      type: "act",
      ...offsets(printed[2], printed[0].length + printed[1].length + 4),
    },
  ]);
});

test("a BOE-A correction target stays a document reference even beside an article", () => {
  const parsed =
    parseEsTcBoeDetail(`<h3 class="documento-tit">Corrección de errores</h3>
 <div class="metadatos"><dl><dd>BOE-A-2024-72</dd></dl></div>
 <div id="textoxslt"><p>Véase el art. 24.1 de la Constitución.</p></div>
 <div id="analisis"><ul><li>Corrige la Sentencia 3/2024 <a href="/buscar/doc.php?id=BOE-A-2024-71">BOE-A-2024-71</a></li></ul></div>`);
  expect(parsed?.correctsBoeIds).toEqual(["BOE-A-2024-71"]);
  expect(parsed?.referencedBoeIds).toEqual(["BOE-A-2024-71"]);
  expect(parsed?.documentAst.metadata.statutes).toEqual([
    "art. 24.1 de la Constitución",
  ]);
});

test("ranges retain both printed endpoints, their shared work and the full citation", () => {
  for (const separator of ["-", "–", " — ", " a ", "‑"]) {
    const source = `arts. 14${separator}16 CE`;
    expect(readBoeProvisions(source)).toEqual({
      provisionCitations: [{ type: "parsed", text: source }],
      provisionMentions: [
        { type: "range", ...offsets(source), from: "14", to: "16", work: "CE" },
      ],
    });
  }
  expect(
    readBoeProvisions("arts. 1, 3.1–4.2 y 6 CE").provisionMentions,
  ).toEqual([
    {
      type: "article",
      ...offsets("arts. 1, 3.1–4.2 y 6 CE"),
      article: "1",
      work: "CE",
    },
    {
      type: "range",
      ...offsets("arts. 1, 3.1–4.2 y 6 CE"),
      from: "3.1",
      to: "4.2",
      work: "CE",
    },
    {
      type: "article",
      ...offsets("arts. 1, 3.1–4.2 y 6 CE"),
      article: "6",
      work: "CE",
    },
  ]);
});

test("paragraph qualifiers retain their exact span and instrument alongside the article", () => {
  for (const qualifier of [
    "párrafo segundo",
    "párrafo último",
    "párrafo 3.º",
  ]) {
    const span = `art. 24.2, ${qualifier}, CE`;
    expect(readBoeProvisions(`Según el ${span}; procede.`)).toEqual({
      provisionCitations: [{ type: "parsed", text: span }],
      provisionMentions: [
        {
          type: "article",
          ...offsets(span, "Según el ".length),
          article: "24.2",
          qualifier,
          work: "CE",
        },
      ],
    });
  }
});

test("lettered coordinates retain the letter, punctuation and instrument", () => {
  for (const article of ["20.1.a)", "20.1. b)", "20.1 c)", "20.1.ñ)"]) {
    const span = `art. ${article} CE`;
    expect(readBoeProvisions(span)).toEqual({
      provisionCitations: [{ type: "parsed", text: span }],
      provisionMentions: [
        { type: "article", ...offsets(span), article, work: "CE" },
      ],
    });
  }
});

test("a provision span is an exact full text substring through its instrument regardless of coordinate parsing", async () => {
  const regions = fc.record({
    start: fc.constantFrom("art.", "arts.", "Artículo", "artículos"),
    number: fc.integer({ min: 1, max: 999 }),
    subdivision: fc.oneof(
      fc
        .uniqueArray(fc.constantFrom("a", "b", "d", "f", "ñ", "z"), {
          minLength: 2,
          maxLength: 6,
        })
        .map(
          (letters) => ` ${letters.map((letter) => `${letter})`).join(" y ")}`,
        ),
      fc.constantFrom(
        " y 24",
        ".1 a) y b)",
        ".1.a)",
        ".2, párrafo segundo,",
        " bis",
        "–16",
        " (ii) y (iv)",
        " letras a), b) y c)",
        "",
      ),
    ),
    separator: fc.constantFrom(" ", "\u00a0", " de la "),
    work: fc.constantFrom(
      "CE",
      "C. E.",
      "Constitución Española",
      "LOTC",
      "Ley Orgánica del Tribunal Constitucional (LOTC)",
      "Ley Orgánica 2/1979",
    ),
  });
  await assertProperty(
    "a provision span is an exact full text substring through its instrument regardless of coordinate parsing",
    fc.property(regions, ({ start, number, subdivision, separator, work }) => {
      const source = `${start} ${number}${subdivision}${separator}${work}`;
      const words = source.split(" ");
      for (let split = 0; split < words.length; split++) {
        const printed =
          split === 0
            ? source
            : `${words.slice(0, split).join(" ")}<br>${words.slice(split).join(" ")}`;
        const parsed =
          parseEsTcBoeDetail(`<h3 class="documento-tit">Sentencia 7/2025</h3>
            <div class="metadatos"><dd>BOE-A-2025-301</dd></div>
            <div id="textoxslt"><p>Véase ${printed}; continúa.</p></div>`);
        const spans = parsed?.provisionCitations.map((citation) =>
          provisionCitationText(
            v.parse(provisionCitationSchema, citation),
            parsed.text,
          ),
        );
        expect(spans, printed).toEqual([
          { status: "quoted", quotation: source },
        ]);
        expect(parsed?.text).toContain(source);
        expect(source).toEndWith(work);
        expect(parsed?.provisionMentions.at(0)).toMatchObject({
          ...offsets(source, "Véase ".length),
          work,
        });
      }
    }),
  );
});

test("compact article lists preserve coordinates across independently spaced tokens", async () => {
  const gap = fc.constantFrom("", " ", "\u00a0", "<br>");
  await assertProperty(
    "compact article lists preserve coordinates across independently spaced tokens",
    fc.property(
      fc.constantFrom("art.", "arts."),
      fc.tuple(gap, gap, gap, gap),
      fc.constantFrom("y", ","),
      (start, [first, second, third, fourth], separator) => {
        const printed = `${start}${first}24${second}${separator}${third}36${fourth}CE`;
        const parsed =
          parseEsTcBoeDetail(`<h3 class="documento-tit">Sentencia 7/2025</h3>
          <div class="metadatos"><dd>BOE-A-2025-301</dd></div>
          <div id="textoxslt"><p>${printed}.</p></div>`);
        expect(parsed?.provisionCitations).toEqual([
          { type: "parsed", text: printed.replaceAll("<br>", " ") },
        ]);
        expect(parsed?.provisionMentions).toEqual(
          ["24", "36"].map((article) => ({
            type: "article",
            ...offsets(printed.replaceAll("<br>", " ")),
            article,
            work: "CE",
          })),
        );
      },
    ),
  );
});

test("incomplete letter parsing keeps the full region with an unverified mention", () => {
  const span = "art. 20.1 a) y b) CE";
  expect(readBoeProvisions(span)).toEqual({
    provisionCitations: [
      { type: "unverified", leadStart: 0, clauseEnd: span.length },
    ],
    provisionMentions: [
      {
        type: "gap:unverified",
        spanKind: "clause",
        ...offsets(span),
        work: "CE",
      },
    ],
  });
});

const subdivisionLabels = [
  "apdo.",
  "párr.",
  "párrs.",
  "núm.",
  "letr.",
  "inc.",
  "disp.",
  "secc.",
  "subapdo.",
] as const;

test("an act after a capitalised continuation is independent of the preceding article", () => {
  for (const continuation of ["Después se aprobó la ", "Ésta cita la ", ""]) {
    const act = "Ley 7/2020";
    const text = `art. 24. ${continuation}${act}`;
    expect(readBoeProvisions(text)).toEqual({
      provisionCitations: [
        { type: "unverified", leadStart: 0, clauseEnd: text.length },
        { type: "parsed", text: act },
      ],
      provisionMentions: [
        {
          type: "gap:unverified",
          spanKind: "clause",
          ...offsets(text),
          work: null,
        },
        { type: "act", ...offsets(act, text.length - act.length) },
      ],
    });
  }
});

test("a chain of subdivision abbreviations never ends the citation before its instrument", async () => {
  const subdivision = fc.tuple(
    fc.constantFrom(
      ...subdivisionLabels,
      "y ss.",
      "disp. adic.",
      "disp. trans.",
      "disp. final",
    ),
    fc.integer({ min: 1, max: 99 }),
  );
  await assertProperty(
    "a chain of subdivision abbreviations never ends the citation before its instrument",
    fc.property(
      fc.integer({ min: 1, max: 999 }),
      fc.array(subdivision, { maxLength: 8 }),
      fc.constantFrom(null, "CE", "LOTC", "Ley Orgánica 2/1979"),
      (number, parts, instrument) => {
        const divisions = parts
          .map(([label, index]) => `, ${label} ${index}`)
          .join("");
        const span = `art. ${number}${divisions}${instrument === null ? "" : ` ${instrument}`}`;
        const text = `Según el ${span}; véase el art. 3 CE.`;
        const parsed = readBoeProvisions(text);
        expect(
          parsed.provisionCitations.map((citation) =>
            provisionCitationText(
              v.parse(provisionCitationSchema, citation),
              text,
            ),
          ),
        ).toEqual([
          { status: "quoted", quotation: span },
          { status: "quoted", quotation: "art. 3 CE" },
        ]);
        expect(parsed.provisionMentions.at(0)).toMatchObject({
          ...offsets(span, "Según el ".length),
          work: instrument,
        });
      },
    ),
  );
});

test("unverified clauses retain all subdivisions and intervening sentences as offsets", () => {
  for (const [source, work] of [
    ["arts. 14 y ss. CE, apdo. 2", "CE"],
    ["art. 24 CE, apdo. 2", "CE"],
    ["art. 24 CE, apartado 2, letra a) resulta aplicable.", "CE"],
    ["art. 24 CE, párrafo segundo. Continúa.", "CE"],
    ["art. 24, párrs. I y II CE", "CE"],
    ["arts. 14 y ss.", null],
    ["art. 24, apdo. 2 resulta aplicable. Sigue.", null],
    ["art. 20.1 a) y b)", null],
    ["art. 24, apdo. 2, párr. 3, disp. adic. 4", null],
  ] as const) {
    expect(readBoeProvisions(source)).toEqual({
      provisionCitations: [
        { type: "unverified", leadStart: 0, clauseEnd: source.length },
      ],
      provisionMentions: [
        {
          type: "gap:unverified",
          spanKind: "clause",
          ...offsets(source),
          work,
        },
      ],
    });
  }
});

test("soft wraps share the work across coordinated articles while separate paragraphs stay separate", () => {
  const page =
    parseEsTcBoeDetail(`<h3 class="documento-tit">Sentencia 7/2025</h3>
    <div class="metadatos"><dd>BOE-A-2025-301</dd></div>
    <div id="textoxslt"><p>arts. 14<br>y 24 CE</p><p>art. 3</p><p>CE</p></div>`);
  expect(page?.provisionCitations).toEqual([
    { type: "parsed", text: "arts. 14 y 24 CE" },
    { type: "parsed", text: "art. 3" },
  ]);
  expect(page?.provisionMentions).toEqual([
    {
      type: "article",
      ...offsets("arts. 14 y 24 CE"),
      article: "14",
      work: "CE",
    },
    {
      type: "article",
      ...offsets("arts. 14 y 24 CE"),
      article: "24",
      work: "CE",
    },
    {
      type: "article",
      ...offsets("art. 3", "arts. 14 y 24 CE\n\n".length),
      article: "3",
      work: null,
    },
  ]);
});

test("unverified clause spans contain every qualifier in any order up to the next boundary", async () => {
  const part = fc.oneof(
    fc.constantFrom(
      "letra a) del apartado 2",
      "párrafo segundo",
      "inciso final",
      "apartado 2 de la letra b)",
    ),
    fc
      .tuple(
        fc.constantFrom(...subdivisionLabels),
        fc.integer({ min: 1, max: 99 }),
      )
      .map(([label, number]) => `${label} ${number}`),
  );
  await assertProperty(
    "unverified clause spans contain every qualifier in any order up to the next boundary",
    fc.property(
      fc.constantFrom("CE", "LOTC", "Ley Orgánica 2/1979"),
      fc.array(part, { maxLength: 4 }),
      fc.array(part, { minLength: 1, maxLength: 5 }),
      fc.constantFrom(". Véase ", "; véase ", "\n\n", " "),
      (work, before, after, boundary) => {
        const span = `${["art. 24", ...before].join(", ")} ${work}, ${after.join(", ")}`;
        const parsed = readBoeProvisions(
          `Según el ${span}${boundary}art. 3 CE.`,
        );
        const overlaps = boundary === " " || boundary === ". Véase ";
        const expected = overlaps ? `${span}${boundary}art. 3 CE.` : span;
        const leadStart = "Según el ".length;
        expect(parsed.provisionCitations).toEqual([
          {
            type: "unverified",
            leadStart,
            clauseEnd: leadStart + expected.length,
          },
          { type: "parsed", text: "art. 3 CE" },
        ]);
        expect(parsed.provisionMentions.at(0)).toEqual({
          type: "gap:unverified",
          spanKind: "clause",
          ...offsets(expected, leadStart),
          work,
        });
      },
    ),
  );
});

test("unverified article leads overlap through mixed-case abbreviated works", async () => {
  await assertProperty(
    "unverified article leads overlap through mixed-case abbreviated works",
    fc.property(
      fc.constantFrom("dall'", "all'", "dell'", ""),
      fc.constantFrom("c. e.", "C. e.", "c. E.", "C. E."),
      fc.constantFrom("cod.", "prov.", "Cost."),
      (prefix, work, abbreviation) => {
        const last = `art. 24 ${work}`;
        const first = `art. 5, ${abbreviation} Especial y ${prefix}${last}`;
        const parsed = readBoeProvisions(`${prefix}${first}; otra cláusula`);
        expect(parsed.provisionCitations).toEqual([
          {
            type: "unverified",
            leadStart: prefix.length,
            clauseEnd: prefix.length + first.length,
          },
          { type: "parsed", text: last },
        ]);
        expect(parsed.provisionMentions).toEqual([
          {
            type: "gap:unverified",
            spanKind: "clause",
            ...offsets(first, prefix.length),
            work: null,
          },
          {
            type: "article",
            ...offsets(last, prefix.length + first.length - last.length),
            article: "24",
            work,
          },
        ]);
      },
    ),
  );
});
