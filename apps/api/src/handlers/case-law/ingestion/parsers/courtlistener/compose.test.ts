import { describe, expect, test } from "bun:test";

import { indexCitationScopes } from "@stll/case-law-parsers/citation-scopes";
import {
  composeCourtListenerText,
  type CourtListenerTextOpinion,
  type CourtListenerTextOutcome,
} from "@stll/case-law-parsers/courtlistener/compose";
import {
  COURTLISTENER_TEXT_LIMITS,
  createTextBudget,
} from "@stll/case-law-parsers/courtlistener/outcome";
import {
  COURTLISTENER_TEXT_FORMATS,
  selectOpinionText,
  type TextStructure,
  textStructureOf,
} from "@stll/case-law-parsers/courtlistener/select";
import { isOpinionType } from "@stll/case-law-parsers/courtlistener/vocabulary";
import {
  type Block,
  CitationDocument,
  type DocumentAst,
  isDocumentAst,
} from "@stll/legal-ast/document-ast";

import type { OpinionRow } from "@/api/handlers/case-law/ingestion/adapters/courtlistener/snapshot-columns";
import {
  opinionRow,
  recordedClusters,
} from "@/api/handlers/case-law/ingestion/adapters/courtlistener/test-records";
import { extractDecisionCitations } from "@/api/handlers/case-law/ingestion/citation-extractor";

import {
  parsedWords,
  recordedOpinionClusters,
  sourceWords,
  wordDifference,
} from "./test-oracle";

const fixture = (clusterId: string): CourtListenerTextOpinion[] => {
  const opinions = recordedOpinionClusters().get(clusterId);
  if (opinions === undefined) {
    throw new Error(`no fixture for cluster ${clusterId}`);
  }
  return opinions;
};

/** The one opinion of a single-row fixture, with some columns replaced. */
const mutated = (
  clusterId: string,
  columns: Partial<Record<keyof OpinionRow, string>>,
): CourtListenerTextOpinion[] =>
  fixture(clusterId).map(({ row, type }) => ({
    row: { ...row, ...columns },
    type,
  }));

const parsed = (outcome: CourtListenerTextOutcome) => {
  if (outcome.status !== "parsed") {
    throw new Error(`expected a parsed cluster, got ${outcome.status}`);
  }
  return outcome;
};

const asDocument = (blocks: readonly Block[]): DocumentAst => ({
  version: 1,
  source: {
    system: "courtlistener",
    documentId: "",
    webUrl: "",
    printUrl: "",
  },
  metadata: {
    caseNumber: null,
    ecli: null,
    court: null,
    decisionDate: null,
    decisionType: null,
    keywords: [],
    statutes: [],
  },
  blocks: [...blocks],
});

const RECORDED = [
  "380339",
  "2099017",
  "5094940",
  "5804213",
  "10637146",
  "10742675",
] as const;

describe("which column becomes an opinion's text", () => {
  const unusableTexts = [
    "Unable to extract document content",
    "Case: 24-12345 Date Filed: 01/01/2024 Page: 1 of 2\n\nUnable to extract document content",
    "Unable to extract document content\n\nUnable to extract document content",
  ];
  const usabilityFormats = COURTLISTENER_TEXT_FORMATS.flatMap((format) =>
    unusableTexts.flatMap((unusableText) => {
      const unusableSources = {
        xml: `<opinion><p>${unusableText.replaceAll("\n\n", "</p><p>")}</p></opinion>`,
        plain: unusableText,
        pre: `<pre>${unusableText}</pre>`,
        html: `<p>${unusableText.replaceAll("\n\n", "</p><p>")}</p>`,
      } as const satisfies Record<TextStructure, string>;
      return Object.entries(unusableSources)
        .filter(([structure]) => {
          if (format === "xml_harvard") {
            return structure === "xml";
          }
          if (format === "plain_text") {
            return structure === "plain";
          }
          return structure !== "plain";
        })
        .map(([structure, source]) => ({ format, structure, source }));
    }),
  );
  test.each(usabilityFormats)(
    "$format/$structure rejects placeholders and selects a later usable representation",
    ({ format, source }) => {
      const row = opinionRow({
        id: "9000000001",
        cluster_id: "9000000002",
        xml_harvard: "",
        [format]: source,
      });
      const rejected = selectOpinionText({
        row,
        type: "020lead",
        budget: createTextBudget(),
      });
      expect(rejected.status).toBe("no-usable-text");
      expect(rejected.attempts).toContainEqual({
        format,
        structure: textStructureOf(format, source),
        reason: "source-placeholder",
      });
      if (format === "plain_text") {
        return;
      }
      const fallback = selectOpinionText({
        row: { ...row, plain_text: "Affirmed." },
        type: "020lead",
        budget: createTextBudget(),
      });
      expect(fallback).toMatchObject({
        status: "parsed",
        format: "plain_text",
      });
    },
  );

  // Each supported structure is reached first as the winner and then as the
  // fallback, by a synthetic mutation that makes the column above it unusable.
  const matrix = [
    {
      name: "Harvard XML wins",
      cluster: "5804213",
      columns: {},
      winner: "xml_harvard/xml",
      refused: [],
    },
    {
      name: "the citation column's XML stands in for malformed Harvard XML",
      cluster: "5804213",
      columns: { xml_harvard: '<opinion type="majority"><p>Truncated' },
      winner: "html_with_citations/xml",
      refused: ["xml_harvard/xml:malformed-xml"],
    },
    {
      name: "the citation column's XML stands in for script-only Harvard XML",
      cluster: "380339",
      columns: { xml_harvard: "<opinion><script>x()</script></opinion>" },
      winner: "html_with_citations/xml",
      refused: ["xml_harvard/xml:no-visible-text"],
    },
    {
      name: "Harvard XML preserves publisher-escaped literal tags before comparison",
      conflict: true,
      cluster: "5804213",
      columns: {
        xml_harvard:
          '<opinion type="majority"><p>&lt;p class="x"&gt;The judgment is affirmed.&lt;/p&gt;</p></opinion>',
      },
      winner: "xml_harvard/xml",
      refused: [],
    },
    {
      name: "a preformatted citation column wins over plain text",
      cluster: "5094940",
      columns: {},
      winner: "html_with_citations/pre",
      refused: ["xml_harvard/xml:blank"],
    },
    {
      name: "plain text stands in for an empty preformatted body",
      cluster: "5094940",
      columns: { html_with_citations: '<pre class="inline">\n</pre>' },
      winner: "plain_text/plain",
      refused: [
        "xml_harvard/xml:blank",
        "html_with_citations/pre:no-visible-text",
        "html_lawbox/html:blank",
        "html_columbia/html:blank",
        "html_anon_2020/html:blank",
        "html/html:blank",
      ],
    },
    {
      name: "plain text wins where it is all there is",
      cluster: "10742675",
      columns: {},
      winner: "plain_text/plain",
      refused: [
        "xml_harvard/xml:blank",
        "html_with_citations/html:blank",
        "html_lawbox/html:blank",
        "html_columbia/html:blank",
        "html_anon_2020/html:blank",
        "html/html:blank",
      ],
    },
  ] as const;

  for (const entry of matrix) {
    const { cluster, columns, name, refused, winner } = entry;
    test(name, () => {
      const outcome = composeCourtListenerText(mutated(cluster, columns));
      if ("conflict" in entry) {
        expect(outcome).toMatchObject({
          status: "held",
          reason: "columns hold different decisions",
        });
      } else {
        expect(outcome.status).toBe("parsed");
      }
      const [report] = outcome.opinions;
      if (report === undefined) {
        throw new Error("expected an opinion report");
      }
      expect(`${report.format ?? "none"}/${report.structure ?? "none"}`).toBe(
        winner,
      );
      expect(
        report.attempts.map(
          ({ format, reason, structure }) => `${format}/${structure}:${reason}`,
        ),
      ).toEqual([...refused]);
    });
  }

  test("reads HTML before a lower-priority plain rendition", () => {
    const outcome = composeCourtListenerText(
      mutated("5094940", { html_with_citations: "<div><p>Opinion.</p></div>" }),
    );
    expect(outcome).toMatchObject({
      status: "held",
      reason: "columns hold different decisions",
    });
    expect(outcome.opinions[0]).toMatchObject({
      selection: "parsed",
      format: "html_with_citations",
    });
  });

  test("holds the cluster when no column is usable", () => {
    const blank = Object.fromEntries(
      COURTLISTENER_TEXT_FORMATS.map((format) => [format, ""]),
    );
    const outcome = composeCourtListenerText(mutated("10742675", blank));
    expect(outcome).toMatchObject({ status: "held", reason: "no-usable-text" });
    expect(outcome.opinions[0]?.attempts).toHaveLength(
      COURTLISTENER_TEXT_FORMATS.length,
    );
  });

  test("holds a cluster whose text columns contain only metadata and placeholders", () => {
    const blank = Object.fromEntries(
      COURTLISTENER_TEXT_FORMATS.map((format) => [format, ""]),
    );
    const outcome = composeCourtListenerText(
      mutated("10742675", {
        ...blank,
        plain_text:
          "Case: 24-12345 Date Filed: 01/01/2024 Page: 1 of 2\n\nUnable to extract document content\n\nUnable to extract document content",
      }),
    );
    expect(outcome).toMatchObject({ status: "held", reason: "no-usable-text" });
    expect(outcome.opinions[0]?.attempts).toContainEqual({
      format: "plain_text",
      structure: "plain",
      reason: "source-placeholder",
    });
  });

  test.each([
    "This opinion has been withdrawn.\n\nOpinion #C-729",
    "This opinion has been\nwithdrawn.\n\nOpinion #C-729",
    "This opinion has been withdrawn.\n\nOpinion #C-730",
    "This opinion has been withdrawn.\n\nOpinion #730",
  ])(
    "rejects a split publisher message after metadata and selects the fallback: %s",
    (message) => {
      const outcome = composeCourtListenerText([
        {
          row: opinionRow({
            xml_harvard: "",
            html_with_citations: `<pre>Office of the Attorney General\n\n${message}</pre>`,
            plain_text: "The court affirms the judgment.",
          }),
          type: "020lead",
        },
      ]);
      expect(outcome.status).toBe("parsed");
      expect(outcome.opinions.at(0)).toMatchObject({
        selection: "parsed",
        format: "plain_text",
      });
      expect(outcome.opinions.at(0)?.attempts).toContainEqual({
        format: "html_with_citations",
        structure: "pre",
        reason: "source-placeholder",
      });
    },
  );

  test("keeps ruling prose when an author introduction is split across blocks", () => {
    const outcome = composeCourtListenerText([
      {
        row: opinionRow({
          xml_harvard: "",
          html_with_citations:
            "<pre>Mr. Justice Zqlrv.\n\ndelivered the opinion of the court.\n\nThis opinion has been withdrawn.\n\nOpinion #C-729</pre>",
          plain_text: "The court affirms the judgment.",
        }),
        type: "020lead",
      },
    ]);
    expect(outcome.status).toBe("parsed");
    expect(outcome.opinions.at(0)).toMatchObject({
      selection: "parsed",
      format: "html_with_citations",
    });
  });

  test("needs the page images where only scan layout is left", () => {
    const blank = Object.fromEntries(
      COURTLISTENER_TEXT_FORMATS.map((format) => [format, ""]),
    );
    const outcome = composeCourtListenerText(
      mutated("10742675", {
        ...blank,
        xml_scan: "<page><word>Affirmed</word></page>",
      }),
    );
    expect(outcome).toMatchObject({
      status: "held",
      reason: "requires-assets",
    });
    expect(outcome.opinions[0]).toMatchObject({ format: "xml_scan" });
  });

  test("holds a body image instead of publishing the text around it", () => {
    const outcome = composeCourtListenerText(
      mutated("5804213", {
        xml_harvard:
          '<opinion type="majority"><p>As shown:</p><img src="https://x.test/f.png"/></opinion>',
      }),
    );
    expect(outcome).toMatchObject({
      status: "held",
      reason: "requires-assets",
    });
  });

  test("one opinion without text holds the others with it", () => {
    const lead = fixture("5804213");
    const blankDissent = {
      row: opinionRow({ id: "1", type: "040dissent", xml_harvard: "" }),
      type: "040dissent" as const,
    };
    expect(composeCourtListenerText([...lead, blankDissent])).toMatchObject({
      status: "held",
      reason: "no-usable-text",
    });
  });
});

describe("the named text limits", () => {
  test("holds a cluster whose markup passes the DOM node limit, untruncated", () => {
    const paragraphs = "<p>x</p>".repeat(
      COURTLISTENER_TEXT_LIMITS.DOM_NODES / 2 + 1,
    );
    const outcome = composeCourtListenerText([
      {
        row: opinionRow({
          id: "1",
          xml_harvard: `<opinion>${paragraphs}</opinion>`,
        }),
        type: "020lead",
      },
    ]);
    expect(outcome).toMatchObject({ status: "held", reason: "over-limit" });
  });

  test("the node limit counts what the tree holds, not what its parser builds", () => {
    const preformatted = (nodes: number) => {
      // The root, the body and its words are nodes too.
      const spans = "<span></span>".repeat(nodes - 3);
      return `<pre>${spans}Disposition affirmed.</pre>`;
    };
    const compose = (columns: Partial<OpinionRow>) =>
      composeCourtListenerText([
        {
          row: opinionRow({ id: "1", xml_harvard: "", ...columns }),
          type: "020lead",
        },
      ]);
    const limit = COURTLISTENER_TEXT_LIMITS.DOM_NODES;
    expect(compose({ html_with_citations: preformatted(limit) })).toMatchObject(
      {
        status: "parsed",
        blocks: [{ plainText: "Disposition affirmed." }],
      },
    );
    expect(
      compose({ html_with_citations: preformatted(limit + 1) }),
    ).toMatchObject({ status: "held", reason: "over-limit" });
    // Signs in a comment are no nodes.
    const comment = `<!-- ${"< ".repeat(2 * limit + 1)}-->`;
    expect(
      compose({
        xml_harvard: `<opinion>${comment}<p>Disposition affirmed.</p></opinion>`,
      }),
    ).toMatchObject({
      status: "parsed",
      blocks: [{ plainText: "Disposition affirmed." }],
    });
  });

  test("holds markup nested past the depth limit instead of exhausting the stack", () => {
    const depth = 50_000;
    const nested = `${"<span>".repeat(depth)}x${"</span>".repeat(depth)}`;
    for (const columns of [
      { xml_harvard: `<opinion><p>${nested}</p></opinion>` },
      { xml_harvard: "", html_with_citations: `<pre>${nested}</pre>` },
    ]) {
      const outcome = composeCourtListenerText([
        { row: opinionRow({ id: "1", ...columns }), type: "020lead" },
      ]);
      expect(outcome).toMatchObject({ status: "held", reason: "over-limit" });
    }
  });

  test("holds a cluster that would emit more blocks than the limit", () => {
    const text = Array.from(
      { length: COURTLISTENER_TEXT_LIMITS.BLOCKS + 1 },
      (_, index) => `Paragraph ${index}.`,
    ).join("\n\n\n");
    const outcome = composeCourtListenerText([
      {
        row: opinionRow({ id: "1", xml_harvard: "", plain_text: text }),
        type: "020lead",
      },
    ]);
    expect(outcome).toMatchObject({ status: "held", reason: "over-limit" });
  });
});

describe("recorded opinions", () => {
  // Word multisets from an oracle that shares no code with the parsers: no
  // word lost, none repeated, for every column any structure here reads.
  test("every supported column conserves its words", () => {
    let checked = 0;
    for (const clusterId of RECORDED) {
      for (const { row, type } of fixture(clusterId)) {
        for (const format of COURTLISTENER_TEXT_FORMATS) {
          const source = row[format];
          const structure = textStructureOf(format, source);
          if (source.trim() === "" || structure === "html") {
            continue;
          }
          const alone = {
            ...row,
            ...Object.fromEntries(
              COURTLISTENER_TEXT_FORMATS.map((other) => [
                other,
                other === format ? source : "",
              ]),
            ),
          };
          const selection = selectOpinionText({
            row: alone,
            type,
            budget: createTextBudget(),
          });
          expect(selection.status).toBe("parsed");
          if (selection.status !== "parsed") {
            continue;
          }
          const blocks = selection.text.units.flatMap(
            ({ blocks: unit }) => unit,
          );
          expect({
            format,
            ...wordDifference(
              sourceWords(structure, source),
              parsedWords(blocks),
            ),
          }).toEqual({
            format,
            missing: [],
            extra: [],
          });
          checked += 1;
        }
      }
    }
    // Harvard XML twice (its own column and the citation column's copy) for
    // three opinions, two preformatted bodies and three plain texts.
    expect(checked).toBe(11);
  });

  test("scope every opinion block exactly once and form a valid document", () => {
    for (const clusterId of RECORDED) {
      const outcome = parsed(composeCourtListenerText(fixture(clusterId)));
      const document = new CitationDocument(outcome);
      const blocks = document.allBlocks();
      const { citationScopes } = outcome;
      expect(indexCitationScopes(document, citationScopes).isOk()).toBe(true);
      const scoped = citationScopes.flatMap(({ blockIds }) => blockIds);
      // Each primary is all opinion. The HTML printings also carry a caption.
      const expected = blocks.filter(
        (block, index) =>
          index < outcome.blocks.length ||
          block.type !== "paragraph" ||
          block.role !== "front-matter",
      );
      expect(scoped.toSorted()).toEqual(
        expected.map(({ id }) => id).toSorted(),
      );
      expect(new Set(blocks.map(({ id }) => id)).size).toBe(blocks.length);
      expect(new Set(blocks.map(({ anchorId }) => anchorId)).size).toBe(
        blocks.length,
      );
      const ast = asDocument(outcome.blocks);
      if (outcome.furtherEditions) {
        ast.furtherEditions = outcome.furtherEditions;
      }
      expect(isDocumentAst(ast)).toBe(true);
    }
  });

  test("the same rows in any order compose the same document", () => {
    for (const clusterId of RECORDED) {
      const opinions = fixture(clusterId);
      expect(composeCourtListenerText(opinions.toReversed())).toEqual(
        composeCourtListenerText(opinions),
      );
      expect(composeCourtListenerText(opinions)).toEqual(
        composeCourtListenerText(opinions),
      );
    }
  });
});

describe("principal text ownership", () => {
  const recordedOpinions = (clusterId: string): CourtListenerTextOpinion[] => {
    const record = recordedClusters().find(
      ({ cluster }) => cluster.id === clusterId,
    );
    if (record === undefined) {
      throw new Error(`no recorded cluster ${clusterId}`);
    }
    return record.opinions.map((row) => {
      if (!isOpinionType(row.type)) {
        throw new Error("undeclared type");
      }
      return { row, type: row.type };
    });
  };

  const compose = (opinions: readonly CourtListenerTextOpinion[]) => ({
    outcome: parsed(composeCourtListenerText(opinions)),
  });

  // Cluster 9114988 (recorded with the record contract): a Supreme Court
  // certiorari denial for three petitions, with Justice White's dissent.
  test("keeps the principal certiorari denial separate from its dissent", () => {
    const { outcome } = compose(recordedOpinions("9114988"));
    expect(outcome.citationScopes.map(({ opinionId }) => opinionId)).toEqual([
      "cl-opinion:9109495",
      "cl-opinion:9109497",
    ]);
    expect(outcome.principal.body).toBe(
      [
        "C. A. 8th Cir.;",
        "C. A. 7th Cir.; and",
        "C. A. 5th Cir. Certiorari denied. Reported below: No. 90-1628, 920 F. 2d 498; No. 91-5013, 925 F. 2d 1064; No. 91-5087, 931 F. 2d 890.",
      ].join("\n"),
    );
    const dissent = outcome.blocks.filter(({ id }) =>
      id.startsWith("o9109497-"),
    );
    expect(dissent[0]).toMatchObject({
      type: "heading",
      plainText: "Justice White,",
    });
    expect(
      dissent
        .slice(1)
        .every(
          (block) => block.type === "paragraph" && block.role === "dissent",
        ),
    ).toBe(true);
    // "investí-*963gate": the page break falls inside the word.
    expect(
      dissent.some(({ plainText }) =>
        plainText.includes("investí-gate other crimes"),
      ),
    ).toBe(true);
  });

  // Cluster 2099017: a per curiam order whose markup opens with an ORDER
  // title before its author line.
  test("preserves the root title in the AST and principal source text", () => {
    const { outcome } = compose(fixture("2099017"));
    expect(outcome.blocks.some((block) => block.plainText === "ORDER")).toBe(
      true,
    );
    expect(outcome.principal.body).toStartWith(
      "ORDER\nAND NOW, this 23rd day of June, 2010",
    );
  });

  test("keeps a unit whose row and markup disagree out of the principal text", () => {
    const { outcome } = compose([
      {
        row: opinionRow({
          id: "1",
          type: "040dissent",
          xml_harvard:
            '<opinion type="majority"><p>The judgment is affirmed.</p></opinion>',
        }),
        type: "040dissent",
      },
    ]);
    expect(outcome.opinions[0]?.classConflicts).toBe(1);
    expect(outcome.principal.body).toBe("");
    expect(outcome.blocks[0]).toMatchObject({ role: "unknown" });
  });

  test("keeps a nested dissent out of the principal text", () => {
    const dissent =
      "I would grant the petition for reasons discussed here. ".repeat(15);
    const { outcome } = compose([
      {
        row: opinionRow({
          id: "1",
          xml_harvard: `<opinion type="majority"><p>Certiorari denied.</p><opinion type="dissent"><author>Justice White, dissenting.</author><p>${dissent}</p></opinion></opinion>`,
        }),
        type: "020lead",
      },
    ]);
    expect(outcome.principal.body).toBe("Certiorari denied.");
    expect(outcome.blocks.at(-1)).toMatchObject({ role: "dissent" });
    expect(outcome.citationScopes.map(({ opinionId }) => opinionId)).toEqual([
      "cl-opinion:1",
      "cl-opinion:1/2",
    ]);
  });

  test("keeps a nested concurrence and a conflicting unit out of the principal text", () => {
    const concurrence =
      "I join the opinion of the Court and write to add a point. ".repeat(12);
    const { outcome } = compose([
      {
        row: opinionRow({
          id: "1",
          xml_harvard: `<casebody><opinion type="majority"><p>The judgment is affirmed.</p><opinion type="concurrence"><p>${concurrence}</p></opinion></opinion><opinion type="dissent"><p>I dissent.</p></opinion></casebody>`,
        }),
        type: "020lead",
      },
    ]);
    expect(outcome.principal.body).toBe("The judgment is affirmed.");
    expect(outcome.opinions[0]?.classConflicts).toBe(1);
    const roles = outcome.blocks.map((block) =>
      block.type === "paragraph" ? block.role : null,
    );
    expect(roles).toEqual(["argumentation", "unknown", "dissent"]);
  });
});

describe("short forms across unproven note boundaries", () => {
  const idTarget = (outcome: CourtListenerTextOutcome) => {
    const { blocks, citationScopes } = parsed(outcome);
    const extracted = extractDecisionCitations({
      country: "USA",
      sourceKey: "us-courtlistener",
      documentAst: asDocument(blocks),
      citationScopes,
      sections: [],
    });
    if (extracted.isErr()) {
      throw new Error(`extraction rejected: ${extracted.error.message}`);
    }
    const { citations, occurrences } = extracted.value;
    return {
      full: citations.map(({ identifierValue }) => identifierValue),
      id: occurrences
        .filter(({ form }) => form === "id")
        .map(({ target }) => target),
    };
  };

  // One opinion, three renderings. Its markup says the middle paragraph is a
  // note, so the body's Id. skips it; layout says nothing of the kind, so the
  // same Id. must not resolve through the note's citation.
  const holding = "The holding follows 410 U.S. 113.";
  const exception = "The exception follows 347 U.S. 483.";
  const pin = "Id. at 120 controls the holding.";

  test("markup that marks the note resolves the body's Id. past it", () => {
    const { full, id } = idTarget(
      composeCourtListenerText([
        {
          row: opinionRow({
            id: "1",
            xml_harvard: `<opinion type="majority"><p>${holding}</p><footnote label="1"><p>${exception}</p></footnote><p>${pin}</p></opinion>`,
          }),
          type: "020lead",
        },
      ]),
    );
    expect(full).toEqual(["410 U.S. 113", "347 U.S. 483"]);
    expect(id).toEqual([
      {
        status: "identified",
        identifiers: [{ type: "reporter-citation", value: "410 U.S. 113" }],
      },
    ]);
  });

  for (const [name, columns] of [
    [
      "plain text",
      {
        xml_harvard: "",
        plain_text: `${holding}\n\n1. ${exception}\n\n${pin}`,
      },
    ],
    [
      "a preformatted body",
      {
        xml_harvard: "",
        html_with_citations: `<pre class="inline">${holding}\n\n1. ${exception}\n\n${pin}</pre>`,
      },
    ],
    [
      "layout text running the note into the next page",
      { xml_harvard: "", plain_text: `${holding}\n1. ${exception}\f${pin}` },
    ],
  ] as const) {
    test(`${name} keeps every full citation and resolves no Id. through the note`, () => {
      const { full, id } = idTarget(
        composeCourtListenerText([
          { row: opinionRow({ id: "1", ...columns }), type: "020lead" },
        ]),
      );
      expect(full).toEqual(["410 U.S. 113", "347 U.S. 483"]);
      expect(id).toHaveLength(1);
      expect(id[0]?.status).toBe("unresolved");
    });
  }
});

describe("cluster front matter and section projection", () => {
  test("retains headmatter outside opinion scopes and principal evidence", () => {
    const opinions = [
      {
        row: opinionRow({
          xml_harvard:
            '<opinion type="majority"><p>Certiorari denied.</p></opinion>',
        }),
        type: "020lead" as const,
      },
    ];
    const body = parsed(composeCourtListenerText(opinions));
    const result = parsed(
      composeCourtListenerText(opinions, {
        headmatter:
          "<parties>State v. Citizen</parties><headnotes><p>A summary.</p></headnotes><p>Caption continuation.</p>",
      }),
    );
    expect(result.principal).toEqual(body.principal);
    expect(result.blocks.slice(0, 3).map((block) => block.plainText)).toEqual([
      "State v. Citizen",
      "A summary.",
      "Caption continuation.",
    ]);
    const scoped = new Set(
      result.citationScopes.flatMap((scope) => scope.blockIds),
    );
    expect(
      result.blocks.slice(0, 3).every((block) => !scoped.has(block.id)),
    ).toBe(true);
    expect(result.sections.map((section) => section.index)).toEqual(
      result.sections.map((_, i) => i),
    );
    expect(result.sections[0]?.type).toBe("header");
    expect(result.sections.map((section) => section.text).join("\n\n")).toBe(
      result.blocks.map((block) => block.plainText).join("\n\n"),
    );
    expect(new Set(result.blocks.map((block) => block.id)).size).toBe(
      result.blocks.length,
    );
  });

  test("holds the complete cluster when nonblank headmatter cannot be retained", () => {
    const opinions = [
      {
        row: opinionRow({
          xml_harvard: "<opinion><p>The judgment is affirmed.</p></opinion>",
        }),
        type: "020lead" as const,
      },
    ];
    expect(
      composeCourtListenerText(opinions, {
        headmatter: '<svg><path d="M0 0"/></svg>',
      }),
    ).toMatchObject({ status: "held", reason: "requires-assets" });
    expect(
      composeCourtListenerText(opinions, {
        headmatter: "<script>nothing readable</script>",
      }),
    ).toMatchObject({ status: "held", reason: "no-usable-text" });
  });
});

test("apparatus deduplicates exact semantic runs, never matching body text", () => {
  const opinions = [
    {
      row: opinionRow({
        xml_harvard:
          '<opinion type="majority"><headnotes><p>Already present.</p></headnotes><p>Body summary.</p></opinion>',
      }),
      type: "020lead" as const,
    },
  ];
  const result = parsed(
    composeCourtListenerText(opinions, {
      headnotes: "<p>Already present.</p>",
      summary: "<p>Body summary.</p>",
      syllabus: "A & B < C.",
    }),
  );
  expect(
    result.blocks.filter((block) => block.plainText === "Already present."),
  ).toHaveLength(1);
  expect(
    result.blocks.filter((block) => block.plainText === "Body summary."),
  ).toHaveLength(2);
  expect(result.textFields).toEqual({
    headnotes: "Already present.",
    summary: "Body summary.",
    syllabus: "A & B < C.",
  });
  expect(
    result.blocks.find((block) => block.plainText === "A & B < C."),
  ).toMatchObject({ role: "syllabus" });
});

test("marked HTML notes outside the opinion container keep their own contiguous scope", () => {
  const result = parsed(
    composeCourtListenerText([
      {
        row: opinionRow({
          xml_harvard: "",
          html_anon_2020:
            '<div class="opinion" opiniontype="majority"><p>Body: 410 U.S. 113.</p></div><div class="footnote" label="1"><p>See 347 U.S. 483.</p><p>Id. at 485.</p></div>',
        }),
        type: "020lead",
      },
    ]),
  );
  const noteBlocks = result.blocks.filter(
    (block) => block.type === "paragraph" && block.note !== undefined,
  );
  expect(noteBlocks).toHaveLength(2);
  expect(result.citationScopes.at(-1)).toMatchObject({
    boundaries: "proven",
    blockIds: noteBlocks.map((block) => block.id),
  });
  const extracted = extractDecisionCitations({
    country: "USA",
    sourceKey: "us-courtlistener",
    documentAst: asDocument(result.blocks),
    citationScopes: result.citationScopes,
    sections: result.sections,
  }).unwrap();
  const targets = extracted.occurrences
    .filter(({ form }) => form === "id")
    .map(({ target }) => target);
  expect(targets).toEqual([
    {
      status: "identified",
      identifiers: [{ type: "reporter-citation", value: "347 U.S. 483" }],
    },
  ]);
  expect(result.principal.body).toBe("Body: 410 U.S. 113.");
});
