import { panic } from "better-result";
import { expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
  STORED_RAW_REPARSE_REJECTION,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { composeCourtListenerText } from "@stll/case-law-parsers/courtlistener/compose";
import { COURTLISTENER_TEXT_FORMATS } from "@stll/case-law-parsers/courtlistener/select";
import {
  isOpinionType,
  OPINION_TYPES,
} from "@stll/case-law-parsers/courtlistener/vocabulary";
import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";
import { documentParts } from "@stll/legal-ast/document-ast";
import { assertProperty } from "@stll/property-testing";

import { decisionEditions } from "@/api/mcp/case-law-decision-outline";
import { METADATA_TEXT_DISPOSITIONS } from "@/api/tests/helpers/case-law-metadata-text-census";

import {
  hasPreparedUsableAst,
  readDocumentCitations,
} from "../../pipeline/decision-projection";
import {
  mapCourtListenerRecord as uncheckedMapCourtListenerRecord,
  mapCourtListenerWithReport,
  reparseStoredRaw,
} from "./map";
import { encodeCourtListenerRaw } from "./raw";
import { admitCourtListenerRecord } from "./record";
import { courtListenerRecord, opinionRow } from "./test-records";

const mapCourtListenerRecord = guardParser(uncheckedMapCourtListenerRecord);
const sentence =
  "The reviewing court holds that the motion was timely and the order stands on the stated grounds. See 123 U.S. 456.";
const lead = opinionRow({
  id: "21",
  per_curiam: "t",
  download_url: "https://example.org/reporter",
  xml_harvard: `<opinion type="majority"><p>${sentence}</p></opinion>`,
});
const dissent = opinionRow({
  id: "22",
  type: "040dissent",
  author_str: "Marlowe",
  xml_harvard:
    '<opinion type="dissent"><author>Marlowe</author><p>I would grant the motion because the notice was not filed before the deadline.</p></opinion>',
});
const combined = opinionRow({
  id: "20",
  type: "010combined",
  author_str: "Other",
  extracted_by_ocr: "t",
  download_url: "https://example.org/slip",
  xml_harvard: "",
  html_with_citations: `<p>${sentence}</p>`,
});
test("primary metadata follows selected opinions and identical versions remain whole", async () => {
  await assertProperty(
    "primary metadata follows selected opinions and identical versions remain whole",
    fc.property(
      fc.shuffledSubarray([lead, dissent, combined], {
        minLength: 3,
        maxLength: 3,
      }),
      (opinions) => {
        const decision = mapCourtListenerRecord(
          courtListenerRecord({ opinions }),
        ).unwrap();
        const direct = mapCourtListenerRecord(
          courtListenerRecord({ opinions: [lead, dissent] }),
        ).unwrap();
        expect(decision.textFields).toEqual(direct.textFields);
        expect(decision.metadata["structure"]).toEqual(
          direct.metadata["structure"],
        );
        expect(decision.documentUrl).toEqual(direct.documentUrl);
        expect(decision.judges).toEqual(direct.judges);
        expect(decision.fulltext).toEqual(direct.fulltext);
        expect(decision.sections).toEqual(direct.sections);
        if (!hasPreparedUsableAst(decision.documentAst)) {
          panic("Missing document");
        }
        const { primary, editions } = documentParts(decision.documentAst);
        expect(primary).toEqual(direct.documentAst.blocks);
        expect(editions).toEqual([
          {
            sourceRowId: "20",
            blocks: mapCourtListenerRecord(
              courtListenerRecord({ opinions: [combined] }),
            )
              .unwrap()
              .documentAst.blocks.filter(({ id }) => id.startsWith("o20-")),
          },
        ]);
        expect(decision.metadata).toMatchObject({
          courtListener: { opinionIds: ["21", "22"] },
          ocr: { any: false },
          opinionAttribution: [
            { opinionId: "21", perCuriam: true },
            { opinionId: "22", authorStr: "Marlowe" },
          ],
          furtherEditionAttribution: [
            {
              opinionId: "20",
              type: "010combined",
              perCuriam: false,
              extractedByOcr: true,
              authorStr: "Other",
            },
          ],
          structure: { opinionTypes: ["020lead", "040dissent"] },
          textSelection: [
            {
              opinionId: "20",
              rendering: { outcome: "other-edition", primaryId: "21" },
            },
            { opinionId: "21", rendering: { outcome: "shown" } },
            {
              opinionId: "22",
              rendering: {
                outcome: "shown",
              },
            },
          ],
        });
        expect(decision.sourceRaw).toContain("https://example.org/slip");
        expect(direct.metadata).not.toHaveProperty("furtherEditionAttribution");
        expect(
          Object.keys(decision.metadata).filter(
            (key) => !Object.hasOwn(METADATA_TEXT_DISPOSITIONS, key),
          ),
        ).toEqual([]);
      },
    ),
  );
});
test("unrecognized structured roles refuse publication and yield one report", () => {
  const statuses: string[] = [];
  const mapped = mapCourtListenerWithReport(
    courtListenerRecord({
      opinions: [
        opinionRow({
          xml_harvard: `<opinion type="unknown-structural-kind"><p>${sentence}</p></opinion>`,
        }),
      ],
    }),
    (x) => {
      statuses.push(x.status);
    },
  );
  expect(mapped.isErr() && mapped.error.reason).toBe("unknown-role");
  expect(statuses).toEqual(["held"]);
});

test("repeated primary findings have a distinct stored-raw refusal", () => {
  const findings = ["notice", "record", "remedy"]
    .map(
      (word) =>
        `<p>${"The court makes an independent finding on ".repeat(6)}${word}.</p>`,
    )
    .join("");
  const input = courtListenerRecord({
    opinions: [
      opinionRow({
        xml_harvard: `<opinion>${findings}${findings}</opinion>`,
      }),
    ],
  });
  const { record } = admitCourtListenerRecord(input).unwrap();
  expect(
    reparseStoredRaw({
      raw: new TextEncoder().encode(encodeCourtListenerRaw(record)),
      contentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
      sourceDocumentId: record.cluster.id,
      caseNumber: "",
      language: "en",
      court: "",
      ecli: null,
      decisionDate: null,
      decisionType: null,
      sourceUrl: null,
      documentUrl: null,
      metadata: {},
    }),
  ).toMatchObject({
    type: "rejected",
    rejection: STORED_RAW_REPARSE_REJECTION.UNRESOLVED_OVERLAP,
  });
});
test("other editions retain outside blocks and local citations without changing the primary", () => {
  const alternate = {
    ...combined,
    html_with_citations: "",
    xml_harvard: `<casebody><decisiondate>Decided October 12, 1991</decisiondate><headnotes>Separate publication note.</headnotes><opinion type="majority"><p>Id. at 457.</p><p>See 410 U.S. 113.</p><p>Id. at 120.</p><p>${sentence}</p></opinion></casebody>`,
  };
  const map = (opinions: ReturnType<typeof opinionRow>[]) =>
    mapCourtListenerRecord(courtListenerRecord({ opinions })).unwrap();
  const original = map([lead]);
  const decision = map([alternate, lead]);
  if (!hasPreparedUsableAst(decision.documentAst)) {
    panic("Missing document");
  }
  const { primary, editions } = documentParts(decision.documentAst);
  expect(primary).toEqual(original.documentAst.blocks);
  expect(editions.at(0)?.blocks.at(0)?.plainText).toContain("October");
  expect(decision.fulltext).toEqual(original.fulltext);
  expect(decision.decisionDate).toBe(original.decisionDate);
  expect(decision.documentUrl).toEqual(original.documentUrl);
  expect(decision.judges).toEqual(original.judges);
  expect(decision.metadata["structure"]).toEqual(
    original.metadata["structure"],
  );
  expect(decision.metadata["opinionAttribution"]).toEqual(
    original.metadata["opinionAttribution"],
  );
  expect(decision.sections).toEqual(original.sections);
  const { citations, occurrences } = readDocumentCitations({
    ...decision,
    sourceKey: "us-courtlistener",
    sections: decision.sections ?? panic("Missing sections"),
  }).unwrap();
  expect(citations).toHaveLength(2);
  expect(occurrences.map((o) => o.target.status)).toEqual([
    "identified",
    "unresolved",
    "identified",
    "identified",
  ]);
  expect(occurrences.at(2)?.target).toEqual(occurrences.at(3)?.target);
  expect(occurrences.at(0)?.target).not.toEqual(occurrences.at(3)?.target);
});

test("publisher dates, status notices and corrections stay in the header", () => {
  const record = courtListenerRecord({
    opinions: [
      opinionRow({
        id: "24",
        xml_harvard: "",
        html_with_citations: [
          '<div class="courtcasedochead">',
          '<div class="caseinfo"><span name="decisiondates"><span name="fileddate"><span name="datetext">April 14, 1992</span>, Filed</span></span></div>',
          "<statusnotice><publicationstatus><p>This opinion may not be treated as precedent.</p></publicationstatus></statusnotice>",
          "<casehistory><priorhistory><casesummary><p>As corrected April 17, 1992.</p></casesummary></priorhistory></casehistory>",
          '<div class="summaries"><div class="disposition"><p>Decision will be entered under Rule 155.</p></div><div class="courtsummary"><p>The publisher summarizes the decision.</p></div></div>',
          "</div>",
          '<div class="courtcasedocbody"><div class="caseopinions"><div class="opinion" opiniontype="majority"><bodytext><p>The opinion begins here.</p></bodytext></div></div></div>',
        ].join(""),
      }),
    ],
  });
  const decision = mapCourtListenerRecord(record).unwrap();
  expect(hasPreparedUsableAst(decision.documentAst)).toBeTrue();
  expect(decision.documentAst.blocks).toMatchObject([
    {
      id: "o24-b1",
      anchorId: "o24-p1",
      role: "front-matter",
      plainText: "April 14, 1992, Filed",
    },
    {
      id: "o24-b2",
      anchorId: "o24-p2",
      role: "front-matter",
      plainText: "This opinion may not be treated as precedent.",
    },
    {
      id: "o24-b3",
      anchorId: "o24-p3",
      role: "front-matter",
      plainText: "As corrected April 17, 1992.",
    },
    {
      role: "apparatus",
      plainText: "Decision will be entered under Rule 155.",
    },
    { role: "summary", plainText: "The publisher summarizes the decision." },
    { role: "argumentation", plainText: "The opinion begins here." },
  ]);
});

test("publisher fields retain their role through unrecognized formatting tags", () => {
  for (const role of ["syllabus", "summary", "headnotes"] as const) {
    const result = composeCourtListenerText([{ row: lead, type: "020lead" }], {
      [role]: "<bold>Damages</bold><p>Judgment affirmed.</p>",
    });
    if (result.status !== "parsed") {
      panic("Expected parsed writings");
    }
    expect(result.blocks.slice(0, 2)).toMatchObject([
      { role, plainText: "Damages" },
      { role, plainText: "Judgment affirmed." },
    ]);
  }
});

const paragraph = fc
  .array(
    fc.constantFrom(
      "notice",
      "affirmed",
      "not",
      "500",
      "700",
      "řád",
      "ﬁled",
      "filed",
    ),
    { minLength: 1, maxLength: 6 },
  )
  .map((words) => `The court considered ${words.join(" ")}.`);
const cluster = fc
  .array(
    fc.record({
      type: fc.constantFrom(
        ...Object.keys(OPINION_TYPES).filter(isOpinionType),
      ),
      author: fc.constantFrom("", "Marlowe", "Ellery"),
      format: fc.constantFrom(...COURTLISTENER_TEXT_FORMATS),
      paragraphs: fc.array(paragraph, { minLength: 1, maxLength: 4 }),
    }),
    { minLength: 1, maxLength: 6 },
  )
  .map((rows) =>
    rows.map(({ type, author, format, paragraphs }, i) => {
      const body = paragraphs.map((p) => `<p>${p}</p>`).join("");
      const markup =
        format === "xml_harvard" ? `<opinion>${body}</opinion>` : body;
      const text = format === "plain_text" ? paragraphs.join("\n\n") : markup;
      return {
        type,
        row: opinionRow({
          id: String(i + 1),
          type,
          author_str: author,
          xml_harvard: "",
          [format]: text,
        }),
      };
    }),
  );

test("every source block survives edition selection independently of row order", async () => {
  await assertProperty(
    "every source block survives edition selection independently of row order",
    fc.property(cluster, fc.nat(), paragraph, (generated, offset, extra) => {
      // Exercise both identical and distinct alternate writings in every run.
      const rows = [
        ...generated,
        {
          type: "020lead" as const,
          row: opinionRow({
            id: "91",
            author_str: "Renshaw",
            xml_harvard: `<opinion><p>${sentence}</p><p>${extra}</p></opinion>`,
          }),
        },
        {
          type: "010combined" as const,
          row: opinionRow({
            id: "92",
            type: "010combined",
            xml_harvard: `<opinion><p>${extra}</p><p>${sentence}</p></opinion>`,
          }),
        },
        {
          type: "010combined" as const,
          row: opinionRow({
            id: "93",
            type: "010combined",
            xml_harvard: `<opinion><p>${sentence}</p><p>The trial court awarded ${offset} dollars.</p></opinion>`,
          }),
        },
      ];
      const rotated = rows
        .slice(offset % rows.length)
        .concat(rows.slice(0, offset % rows.length))
        .toReversed();
      const result = composeCourtListenerText(rows);
      expect(composeCourtListenerText(rotated)).toEqual(result);
      if (result.status !== "parsed") {
        panic("Expected parsed writings");
      }
      const { primary, editions } = documentParts(result);
      expect(
        result.opinions.find((o) => o.opinionId === "92")?.rendering.outcome,
      ).toBe("other-edition");
      expect(editions.some((e) => e.sourceRowId === "93")).toBeTrue();
      expect(new Set(editions.map(({ sourceRowId }) => sourceRowId)).size).toBe(
        editions.length,
      );
      for (const row of rows) {
        const id = row.row.id;
        const inRow = (block: (typeof primary)[number]) =>
          block.id.startsWith(`o${id}-`);
        const single = composeCourtListenerText([row]);
        if (single.status !== "parsed") {
          panic("Missing source");
        }
        const source = single.blocks.filter(inRow);
        expect(source.length).toBeGreaterThan(0);
        const choice =
          result.opinions.find((o) => o.opinionId === row.row.id)?.rendering ??
          panic("Unaccounted source");
        const edition = editions.find((e) => e.sourceRowId === id);
        if (choice.outcome === "shown") {
          expect(primary.filter(inRow)).toEqual(source);
          expect(edition).toBeUndefined();
        } else {
          expect(choice.outcome).toBe("other-edition");
          expect(primary.filter(inRow)).toEqual([]);
          expect(edition?.blocks).toEqual(source);
        }
      }
    }),
  );
});

test("a dissent filed as 010combined beside a lead stands whole in the model text", () => {
  const dissentFirst =
    "Justice Alden, dissenting. The record does not support summary disposition on the limitations defense.";
  const dissentSecond =
    "I would reverse the order and remand for findings on the notice date.";
  const record = courtListenerRecord({
    opinions: [
      lead,
      opinionRow({
        id: "25",
        type: "010combined",
        author_str: "Alden",
        xml_harvard: "",
        html_with_citations: `<p>${dissentFirst}</p><p>${dissentSecond}</p>`,
      }),
    ],
  });
  const mapped = mapCourtListenerRecord(record);
  expect(mapped.isOk()).toBe(true);
  if (mapped.isErr()) {
    return;
  }
  const ast = mapped.value.documentAst;
  if (!hasPreparedUsableAst(ast)) {
    panic("Missing document");
  }
  expect(ast.furtherEditions).toHaveLength(1);
  expect(ast.furtherEditions?.[0]?.sourceRowId).toBe("25");
  const joined = decisionEditions(ast);
  expect(joined).not.toBeNull();
  expect(joined?.text).toContain(sentence);
  expect(joined?.text).toContain(
    "\n\n[Further text of this decision from the source]\n\n",
  );
  expect(joined?.text).toContain(`${dissentFirst}\n\n${dissentSecond}`);
});
