import { describe, expect, test } from "bun:test";

import { settledAnchor } from "./applied-anchor";
import {
  APPARATUS_ROLES,
  blockSpacingReading,
  documentParts,
  getDocumentAstMetadata,
  hasReadableAst,
  hasUsableAst,
  HEADING_ROLES,
  headMatterOrderDegradations,
  headMatterPrecedesBody,
  isApparatusRole,
  isDocumentAst,
  isUnreadBlock,
  omitDerivablePlainText,
  PARAGRAPH_ROLES,
  parseDocumentAst,
  parseUsableDocumentAst,
  persistedAstDegradations,
  resolveDocumentAnchor,
  resolveDocumentHeadingAnchor,
  withProjectedPlainText,
  withUniqueBlockIdentities,
} from "./document-ast";
import type {
  Block,
  DocumentAst,
  Inline,
  ParagraphNote,
  ParagraphRole,
} from "./document-ast";
import {
  E_SBIRKA_ANCHORS,
  PL_SEJM_ANCHORS,
  SLOV_LEX_ANCHORS,
} from "./statute-anchor-scheme";
import type { StatuteAnchorScheme } from "./statute-anchor-scheme";

/** A Czech statute's blocks, read in e-Sbírka's anchor grammar. */
const czech = (blocks: readonly Block[]) => ({
  blocks,
  scheme: E_SBIRKA_ANCHORS,
});

/** The role of a block that carries one, for assertions over mixed lists. */
const roleOf = (block: Block | undefined): string | undefined =>
  block === undefined || block.type === "image" ? undefined : block.role;

const documentAst = {
  version: 1,
  source: {
    system: "cz-nsoud",
    documentId: "30-cdo-161-2024",
    webUrl: "https://example.test/decision",
    printUrl: "https://example.test/decision/print",
  },
  metadata: {
    caseNumber: "30 Cdo 161/2024",
    ecli: "ECLI:CZ:NS:2024:30.CDO.161.2024.1",
    court: "Nejvyšší soud",
    decisionDate: "2024-03-15",
    decisionType: "rozsudek",
    keywords: ["procesní právo"],
    statutes: ["99/1963 Sb."],
  },
  blocks: [
    {
      id: "h1",
      anchorId: "h-1",
      type: "heading",
      level: 1,
      role: "decision-title",
      inlines: [{ type: "text", text: "Rozsudek" }],
      plainText: "Rozsudek",
    },
    {
      id: "p1",
      anchorId: "p-1",
      type: "paragraph",
      role: "intro",
      inlines: [{ type: "text", text: "Soud rozhodl..." }],
      plainText: "Soud rozhodl...",
    },
  ],
} satisfies DocumentAst;

describe("document anchor resolution", () => {
  const blocks = [
    {
      id: "h-main",
      anchorId: "cl_7",
      type: "heading",
      level: 2,
      inlines: [{ type: "text", text: "Čl. 7" }],
      plainText: "Čl. 7",
    },
    {
      id: "h-annex",
      anchorId: "prilohy-cl_7",
      type: "heading",
      level: 2,
      inlines: [{ type: "text", text: "Čl. 7" }],
      plainText: "Čl. 7",
    },
    {
      id: "p-annex",
      anchorId: "prilohy-cl_7-odst_1",
      type: "paragraph",
      inlines: [{ type: "text", text: "First paragraph." }],
      plainText: "First paragraph.",
    },
  ] satisfies Block[];

  test("an exact anchor wins over a structurally qualified suffix", () => {
    expect(
      resolveDocumentHeadingAnchor(czech(blocks), settledAnchor("cl_7"))?.id,
    ).toBe("h-main");
  });

  test("a unique structural suffix resolves for headings and subdivisions", () => {
    expect(
      resolveDocumentHeadingAnchor(
        czech(blocks.slice(1)),
        settledAnchor("cl_7"),
      )?.id,
    ).toBe("h-annex");
    expect(
      resolveDocumentAnchor(czech(blocks), settledAnchor("cl_7-odst_1"))?.id,
    ).toBe("p-annex");
  });

  test("an ambiguous structural suffix resolves nowhere", () => {
    const repeated = [
      ...blocks.slice(1),
      {
        id: "h-second",
        anchorId: "schedule-cl_7",
        type: "heading",
        level: 2,
        inlines: [{ type: "text", text: "Čl. 7" }],
        plainText: "Čl. 7",
      },
    ] satisfies Block[];

    expect(
      resolveDocumentHeadingAnchor(czech(repeated), settledAnchor("cl_7")),
    ).toBeNull();
  });

  test("a suffix is a tail of whole segments in the publisher's grammar", () => {
    // In Slov-Lex `-` joins a kind to its value, so `cl_7` read there is no
    // path step of `prilohy-cl_7`.
    expect(
      resolveDocumentHeadingAnchor(
        { blocks: blocks.slice(1), scheme: SLOV_LEX_ANCHORS },
        settledAnchor("cl_7"),
      ),
    ).toBeNull();
  });
});

describe("an annex named by its number", () => {
  const annexHeading = (anchorId: string, text: string): Block => ({
    id: anchorId,
    anchorId,
    type: "heading",
    level: 1,
    inlines: [{ type: "text", text }],
    plainText: text,
  });
  const foundByPolishNames = (blocks: Block[], scheme: StatuteAnchorScheme) =>
    ["zal_2", "zał. 2", "Załącznik nr 2"].map(
      (name) =>
        resolveDocumentAnchor({ blocks, scheme }, settledAnchor(name))?.id ??
        null,
    );

  test("a Polish annex name finds no Czech or Slovak annex", () => {
    expect(
      foundByPolishNames(
        [annexHeading("pril_2", "Příloha č. 2")],
        E_SBIRKA_ANCHORS,
      ),
    ).toEqual([null, null, null]);
    expect(
      foundByPolishNames(
        [annexHeading("prilohy.priloha-priloha_c_2", "Príloha č. 2")],
        SLOV_LEX_ANCHORS,
      ),
    ).toEqual([null, null, null]);
  });

  test("a Polish annex name finds the Polish annex", () => {
    expect(
      foundByPolishNames(
        [annexHeading("zal_2", "Załącznik nr 2")],
        PL_SEJM_ANCHORS,
      ),
    ).toEqual(["zal_2", "zal_2", "zal_2"]);
  });

  // The tail of 134/2016 Sb. (public procurement): annexes after the
  // signatures, each a heading the publisher anchors `pril_<n>`.
  const procurement = [
    annexHeading("par_272", "§ 272"),
    annexHeading("pril_2", "Příloha č. 2 k zákonu č. 134/2016 Sb."),
    annexHeading(
      "pril_3",
      "Příloha č. 3 k zákonu č. 134/2016 Sb.\nTrestné činy vylučující prokázání splnění základní způsobilosti podle § 74 odst. 1 písm. a)",
    ),
    {
      id: "p-3",
      anchorId: "pril_3-frag_8775881",
      type: "paragraph",
      inlines: [{ type: "text", text: "Pro účely prokázání …" }],
      plainText: "Pro účely prokázání …",
    },
  ] satisfies Block[];

  test("every spelling of the number reaches the publisher's annex anchor", () => {
    for (const requested of [
      "pril_3",
      "priloha_3",
      "příloha č. 3",
      "Příloha 3",
      "annex_3",
    ]) {
      expect({
        requested,
        heading: resolveDocumentHeadingAnchor(
          czech(procurement),
          settledAnchor(requested),
        )?.anchorId,
      }).toEqual({ requested, heading: "pril_3" });
    }
  });

  test("Slov-Lex's annex anchors, which embed the act, are reached by number", () => {
    const slovak = [
      annexHeading(
        "prilohy.priloha-priloha_c_1_k_zakonu_c_108_2024_z_z",
        "Príloha č. 1 k zákonu č. 108/2024 Z. z.",
      ),
      annexHeading(
        "prilohy.priloha-priloha_c_2_k_zakonu_c_108_2024_z_z",
        "Príloha č. 2 k zákonu č. 108/2024 Z. z.",
      ),
    ] satisfies Block[];
    expect(
      resolveDocumentHeadingAnchor(
        { blocks: slovak, scheme: SLOV_LEX_ANCHORS },
        settledAnchor("priloha_2"),
      )?.anchorId,
    ).toBe("prilohy.priloha-priloha_c_2_k_zakonu_c_108_2024_z_z");
  });

  test("a number no annex carries, or two annexes carry, resolves nowhere", () => {
    expect(
      resolveDocumentHeadingAnchor(
        czech(procurement),
        settledAnchor("priloha_9"),
      ),
    ).toBeNull();
    const twoFirstAnnexes = [
      annexHeading(
        "prilohy.priloha-priloha_c_1_k_zakonu_c_108_2024_z_z",
        "Príloha č. 1 k zákonu č. 108/2024 Z. z.",
      ),
      annexHeading(
        "prilohy.priloha-priloha_c_1_k_zakonu_c_311_2001_z_z",
        "Príloha č. 1 k zákonu č. 311/2001 Z. z.",
      ),
    ] satisfies Block[];
    expect(
      resolveDocumentHeadingAnchor(
        { blocks: twoFirstAnnexes, scheme: SLOV_LEX_ANCHORS },
        settledAnchor("priloha_1"),
      ),
    ).toBeNull();
  });

  test("a compound designator is read whole", () => {
    expect(
      resolveDocumentHeadingAnchor(
        czech([...procurement, annexHeading("pril_3:2", "Příloha")]),
        settledAnchor("priloha 3:2"),
      )?.anchorId,
    ).toBe("pril_3:2");
  });
});

describe("isDocumentAst", () => {
  test("accepts a well-formed v1 document AST", () => {
    expect(isDocumentAst(documentAst)).toBe(true);
  });

  test("rejects duplicate block ids and anchor ids", () => {
    const first = documentAst.blocks.at(0);
    const second = documentAst.blocks.at(1);
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    if (first === undefined || second === undefined) {
      return;
    }
    expect(isDocumentAst({ ...documentAst, blocks: [first, first] })).toBe(
      false,
    );
    expect(
      isDocumentAst({
        ...documentAst,
        blocks: [first, { ...second, anchorId: first.anchorId }],
      }),
    ).toBe(false);
  });

  test("rejects an AST missing required source and metadata", () => {
    expect(isDocumentAst({ version: 1, blocks: [] })).toBe(false);
  });

  test("accepts extra unknown top-level fields (guard does not reject extras)", () => {
    expect(isDocumentAst({ ...documentAst, somethingElse: true })).toBe(true);
  });

  test("rejects an AST whose blocks contain malformed elements", () => {
    expect(
      isDocumentAst({ version: 1, blocks: [{ junk: true }, 42, null] }),
    ).toBe(false);
  });

  test("rejects malformed nested inline content", () => {
    expect(
      isDocumentAst({
        ...documentAst,
        blocks: [
          {
            ...documentAst.blocks[0],
            inlines: [{ type: "bold", children: [{ junk: true }] }],
          },
        ],
      }),
    ).toBe(false);
  });

  test("rejects non-object metadata", () => {
    expect(
      isDocumentAst({ version: 1, blocks: [], metadata: "not-an-object" }),
    ).toBe(false);
  });

  test("rejects a missing version", () => {
    expect(isDocumentAst({ blocks: [] })).toBe(false);
  });

  test("rejects a wrong-typed version", () => {
    expect(isDocumentAst({ version: "1", blocks: [] })).toBe(false);
    expect(isDocumentAst({ version: 2, blocks: [] })).toBe(false);
    expect(isDocumentAst({ version: 1.5, blocks: [] })).toBe(false);
    expect(isDocumentAst({ version: true, blocks: [] })).toBe(false);
  });

  test("rejects missing blocks", () => {
    expect(isDocumentAst({ version: 1 })).toBe(false);
  });

  test("rejects non-array blocks", () => {
    expect(isDocumentAst({ version: 1, blocks: {} })).toBe(false);
    expect(isDocumentAst({ version: 1, blocks: "[]" })).toBe(false);
    expect(isDocumentAst({ version: 1, blocks: null })).toBe(false);
  });

  test("rejects non-object inputs", () => {
    expect(isDocumentAst(null)).toBe(false);
    expect(isDocumentAst(undefined)).toBe(false);
    expect(isDocumentAst("string")).toBe(false);
    expect(isDocumentAst(1)).toBe(false);
    expect(isDocumentAst(true)).toBe(false);
  });

  test("rejects an array (arrays lack a numeric version of 1)", () => {
    expect(isDocumentAst([])).toBe(false);
    expect(isDocumentAst([{ version: 1, blocks: [] }])).toBe(false);
  });

  test("invariant: never accepts when version is anything but the literal 1", () => {
    const blocks: unknown[] = [];
    const nonOneVersions: unknown[] = [
      0,
      -1,
      2,
      "1",
      1.0001,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      null,
      undefined,
      false,
      true,
      {},
      [1],
    ];
    for (const version of nonOneVersions) {
      expect(isDocumentAst({ version, blocks })).toBe(false);
    }
  });

  test("invariant: rejects every primitive input", () => {
    const primitives: unknown[] = [
      "",
      "x",
      0,
      1,
      -3.14,
      true,
      false,
      null,
      undefined,
      Symbol("s"),
      123n,
    ];
    for (const primitive of primitives) {
      expect(isDocumentAst(primitive)).toBe(false);
    }
  });
});

describe("parseDocumentAst", () => {
  test("parses a JSON string into an AST", () => {
    expect(parseDocumentAst(JSON.stringify(documentAst))).toEqual(documentAst);
  });

  test("passes through an already-parsed AST object", () => {
    expect(parseDocumentAst(documentAst)).toEqual(documentAst);
  });

  test("normalizes sparse historical v1 ASTs", () => {
    expect(parseDocumentAst({ version: 1, blocks: [] })).toEqual({
      version: 1,
      source: { system: "", documentId: "", webUrl: "", printUrl: "" },
      metadata: {
        caseNumber: null,
        ecli: null,
        court: null,
        decisionDate: null,
        decisionType: null,
        keywords: [],
        statutes: [],
      },
      blocks: [],
    });
  });

  test("returns null for null and undefined", () => {
    expect(parseDocumentAst(null)).toBe(null);
    expect(parseDocumentAst(undefined)).toBe(null);
  });

  test("returns null for invalid JSON strings", () => {
    expect(parseDocumentAst("{not json")).toBe(null);
    expect(parseDocumentAst("")).toBe(null);
  });

  test("returns null for a JSON string that parses but is not an AST", () => {
    expect(parseDocumentAst(JSON.stringify({ version: 2, blocks: [] }))).toBe(
      null,
    );
    expect(parseDocumentAst("[]")).toBe(null);
    expect(parseDocumentAst("42")).toBe(null);
    expect(parseDocumentAst('"a string"')).toBe(null);
  });

  test("returns null for non-AST objects", () => {
    expect(parseDocumentAst({ version: 1 })).toBe(null);
    expect(parseDocumentAst({ blocks: [] })).toBe(null);
  });

  test("invariant: parsing a stringified AST round-trips through the guard", () => {
    const parsed = parseDocumentAst(JSON.stringify(documentAst));
    expect(parsed).toEqual(documentAst);
    expect(parsed === null ? false : isDocumentAst(parsed)).toBe(true);
  });

  test("round-trips additive footnote metadata on a v1 paragraph", () => {
    const withFootnote = {
      ...documentAst,
      blocks: [
        ...documentAst.blocks,
        {
          id: "fn1",
          anchorId: "_ftn1",
          type: "paragraph",
          note: { type: "footnote", label: "1" },
          inlines: [{ type: "text", text: "[1] Note" }],
          plainText: "[1] Note",
        },
      ],
    } as const satisfies DocumentAst;

    expect(parseDocumentAst(JSON.stringify(withFootnote))).toEqual(
      withFootnote,
    );
  });

  test("round-trips additive list depth on a v1 paragraph", () => {
    const withListDepth = {
      ...documentAst,
      blocks: [
        ...documentAst.blocks,
        {
          id: "li1",
          anchorId: "par_2-odst_1-pism_a",
          type: "paragraph",
          listDepth: 1,
          inlines: [{ type: "text", text: "a) provider" }],
          plainText: "a) provider",
        },
      ],
    } as const satisfies DocumentAst;

    expect(parseDocumentAst(JSON.stringify(withListDepth))).toEqual(
      withListDepth,
    );
  });
});

describe("getDocumentAstMetadata", () => {
  test("returns the metadata of a valid AST", () => {
    expect(getDocumentAstMetadata(documentAst)).toEqual(documentAst.metadata);
  });

  test("returns metadata when parsing from a JSON string", () => {
    expect(getDocumentAstMetadata(JSON.stringify(documentAst))).toEqual(
      documentAst.metadata,
    );
  });

  test("returns null when the input is not a valid AST", () => {
    expect(getDocumentAstMetadata(null)).toBe(null);
    expect(getDocumentAstMetadata("nope")).toBe(null);
    expect(getDocumentAstMetadata({ version: 2 })).toBe(null);
  });

  test("returns null when an AST has no metadata field", () => {
    expect(getDocumentAstMetadata({ version: 1, blocks: [] })).toBe(null);
  });
});

describe("hasUsableAst", () => {
  test("accepts an AST with at least one block", () => {
    expect(hasUsableAst(documentAst)).toBe(true);
  });

  test("rejects an AST with empty blocks", () => {
    expect(hasUsableAst({ version: 1, blocks: [] })).toBe(false);
  });

  test("rejects anything that is not a valid AST", () => {
    expect(hasUsableAst(null)).toBe(false);
    expect(hasUsableAst({ version: 2, blocks: [{ a: 1 }] })).toBe(false);
    expect(hasUsableAst("string")).toBe(false);
  });
});

describe("parseUsableDocumentAst", () => {
  test("normalizes persisted ASTs and requires at least one valid block", () => {
    const sparseAst = { version: 1, blocks: documentAst.blocks };
    const parsed = parseUsableDocumentAst(sparseAst);

    expect(parsed?.blocks).toEqual(documentAst.blocks);
    expect(parsed === null ? false : isDocumentAst(parsed)).toBe(true);
    expect(parseUsableDocumentAst({ version: 1, blocks: [] })).toBe(null);
    expect(
      parseUsableDocumentAst({ version: 1, blocks: [{ junk: true }] }),
    ).toBe(null);
  });
});

describe("withProjectedPlainText", () => {
  const tableAst = (cellText: string): DocumentAst => ({
    ...documentAst,
    blocks: [
      {
        id: "t1",
        anchorId: "t-1",
        type: "table",
        role: "metadata-table",
        rows: [
          [
            { inlines: [{ type: "text", text: cellText }], plainText: "stale" },
            { inlines: [{ type: "text", text: "NS" }], plainText: "stale" },
          ],
          [{ inlines: [{ type: "text", text: "Rok" }], plainText: "stale" }],
        ],
        plainText: "stale table text",
      },
    ],
  });

  test("collapses a letter-spaced table cell into the table's own text", () => {
    const [block] = withProjectedPlainText(tableAst("z a m i e t a")).blocks;

    if (block?.type !== "table") {
      throw new Error("expected a table block");
    }
    // The corpus index reads the table-level field for a table, so a
    // letter-spaced cell has to be findable by its collapsed form here,
    // not only inside the cell.
    expect(block.rows[0]?.[0]?.plainText).toBe("zamieta");
    expect(block.plainText).toBe("zamieta\tNS\nRok");
  });

  test("derives the table text from the projected cells, not the parser's", () => {
    const [block] = withProjectedPlainText(tableAst("Soud")).blocks;

    if (block?.type !== "table") {
      throw new Error("expected a table block");
    }
    expect(block.plainText).toBe("Soud\tNS\nRok");
  });

  test("keeps the table's own text on the wire, being unrebuildable", () => {
    const projected = withProjectedPlainText(tableAst("z a m i e t a"));
    const wireAst = omitDerivablePlainText(projected);
    const [wire] = wireAst.blocks;

    if (wire?.type !== "table") {
      throw new Error("expected a table block");
    }
    expect(wire.plainText).toBe("zamieta\tNS\nRok");
    expect(wire.rows[0]?.[0]).not.toHaveProperty("plainText");
    expect(parseDocumentAst(JSON.stringify(wireAst))).toEqual(projected);
  });
});

describe("persisted roles outside the declared sets", () => {
  const withRoles = (
    heading: string | undefined,
    paragraph: string | undefined,
  ) => ({
    ...documentAst,
    blocks: [
      { ...documentAst.blocks[0], role: heading },
      { ...documentAst.blocks[1], role: paragraph },
    ],
  });

  test("the canonical guard rejects a role a writer does not declare", () => {
    expect(isDocumentAst(withRoles("decision-title", "not-a-role"))).toBe(
      false,
    );
    expect(isDocumentAst(withRoles("not-a-role", "intro"))).toBe(false);
  });

  test("the persisted reader keeps the document and degrades the role", () => {
    const parsed = parseDocumentAst(withRoles("not-a-role", "not-a-role"));
    expect(parsed).not.toBeNull();
    expect(parsed?.blocks.map(roleOf)).toEqual([undefined, "unknown"]);
  });

  test("the persisted reader leaves declared roles untouched", () => {
    const parsed = parseDocumentAst(withRoles("section-heading", "holding"));
    expect(parsed?.blocks.map(roleOf)).toEqual(["section-heading", "holding"]);
  });

  test("reports what it degraded, by block", () => {
    expect(
      persistedAstDegradations(withRoles("section-heading", "verdict")),
    ).toEqual([
      { kind: "block-role", blockId: "p1", type: "paragraph", role: "verdict" },
    ]);
    expect(persistedAstDegradations(withRoles("title", "intro"))).toEqual([
      { kind: "block-role", blockId: "h1", type: "heading", role: "title" },
    ]);
    expect(
      persistedAstDegradations(withRoles("decision-title", undefined)),
    ).toEqual([]);
  });

  test("reports nothing for a value that is not an AST", () => {
    expect(persistedAstDegradations(null)).toEqual([]);
    expect(persistedAstDegradations({ blocks: "none" })).toEqual([]);
  });

  test("invariant: every declared role survives the persisted reader unchanged", () => {
    for (const role of PARAGRAPH_ROLES) {
      const stored = withRoles("decision-title", role);
      expect(roleOf(parseDocumentAst(stored)?.blocks[1])).toBe(role);
      expect(persistedAstDegradations(stored)).toEqual([]);
    }
    for (const role of HEADING_ROLES) {
      const stored = withRoles(role, undefined);
      expect(roleOf(parseDocumentAst(stored)?.blocks[0])).toBe(role);
      expect(persistedAstDegradations(stored)).toEqual([]);
    }
  });
});

describe("apparatus roles", () => {
  /**
   * The fold is a decision about publisher-authored matter, so the set is
   * declared once and every reader asks this guard. A role added to
   * `APPARATUS_ROLES` must be a declared paragraph role, which the
   * `satisfies` on the array already forces; this pins the runtime half.
   */
  test("names exactly the declared publisher-authored roles", () => {
    for (const role of APPARATUS_ROLES) {
      expect(PARAGRAPH_ROLES).toContain(role);
      expect(isApparatusRole(role)).toBe(true);
    }
  });

  test("the bench and the court's own words are not folded away", () => {
    const notFolded = [
      "panel",
      "intro",
      "holding",
      "quote",
      "unknown",
    ] as const satisfies readonly ParagraphRole[];
    for (const role of notFolded) {
      expect(isApparatusRole(role)).toBe(false);
    }
    expect(isApparatusRole(undefined)).toBe(false);
    expect(isApparatusRole("not-a-role")).toBe(false);
  });
});

describe("image blocks", () => {
  const imageAst = (image: Record<string, unknown>) => ({
    ...documentAst,
    blocks: [{ id: "i1", anchorId: "i-1", type: "image", ...image }],
  });

  const seal = {
    src: "https://assets.test/seal.png",
    alt: "Court seal",
    width: 120,
    height: 120,
    plainText: "Court seal",
  };

  test("accepts an addressed, sized figure", () => {
    expect(isDocumentAst(imageAst(seal))).toBe(true);
  });

  test("rejects bytes carried inline instead of an address", () => {
    expect(
      isDocumentAst(
        imageAst({ ...seal, src: "data:image/png;base64,iVBORw0KGgo=" }),
      ),
    ).toBe(false);
    expect(
      isDocumentAst(imageAst({ ...seal, src: "http://assets.test/s.png" })),
    ).toBe(false);
    expect(isDocumentAst(imageAst({ ...seal, src: "seal.png" }))).toBe(false);
  });

  test("rejects a non-integer or non-positive size", () => {
    expect(isDocumentAst(imageAst({ ...seal, width: 0 }))).toBe(false);
    expect(isDocumentAst(imageAst({ ...seal, height: 1.5 }))).toBe(false);
    expect(isDocumentAst(imageAst({ ...seal, width: -4 }))).toBe(false);
  });

  test("derives plainText from the alt text, and rebuilds it on the wire", () => {
    const parsed = parseDocumentAst(imageAst(seal));
    if (parsed === null) {
      throw new Error("expected a parsed AST");
    }
    const projected = withProjectedPlainText(parsed);
    expect(projected.blocks.at(0)?.plainText).toBe("Court seal");

    const wire = omitDerivablePlainText(projected);
    expect(wire.blocks.at(0)).not.toHaveProperty("plainText");
    expect(parseDocumentAst(JSON.stringify(wire))).toEqual(projected);
  });

  test("a figure with no alt text carries no text at all", () => {
    const { alt: _alt, ...unlabelled } = seal;
    const parsed = parseDocumentAst(
      imageAst({ ...unlabelled, plainText: "stale" }),
    );
    if (parsed === null) {
      throw new Error("expected a parsed AST");
    }
    expect(withProjectedPlainText(parsed).blocks.at(0)?.plainText).toBe("");
  });
});

describe("table cell spans and header cells", () => {
  const cellAst = (cell: Record<string, unknown>) => ({
    ...documentAst,
    blocks: [
      {
        id: "t1",
        anchorId: "t-1",
        type: "table",
        rows: [[{ inlines: [{ type: "text", text: "Rok" }], ...cell }]],
        plainText: "Rok",
      },
    ],
  });

  test("accepts a spanning header cell", () => {
    expect(
      isDocumentAst(
        cellAst({ plainText: "Rok", colSpan: 2, rowSpan: 3, header: true }),
      ),
    ).toBe(true);
  });

  test("rejects a span of one: the default is written by omitting it", () => {
    expect(isDocumentAst(cellAst({ plainText: "Rok", colSpan: 1 }))).toBe(
      false,
    );
    expect(isDocumentAst(cellAst({ plainText: "Rok", rowSpan: 1 }))).toBe(
      false,
    );
    expect(isDocumentAst(cellAst({ plainText: "Rok", colSpan: 2.5 }))).toBe(
      false,
    );
  });

  test("keeps spans and header flags across the wire round trip", () => {
    const parsed = parseDocumentAst(
      cellAst({ colSpan: 2, rowSpan: 2, header: true }),
    );
    if (parsed === null) {
      throw new Error("expected a parsed AST");
    }
    const projected = withProjectedPlainText(parsed);
    expect(
      parseDocumentAst(JSON.stringify(omitDerivablePlainText(projected))),
    ).toEqual(projected);

    const [block] = projected.blocks;
    if (block?.type !== "table") {
      throw new Error("expected a table block");
    }
    expect(block.rows[0]?.[0]).toEqual({
      inlines: [{ type: "text", text: "Rok" }],
      plainText: "Rok",
      colSpan: 2,
      rowSpan: 2,
      header: true,
    });
  });

  test("keeps a footnote table's membership across the wire round trip", () => {
    const ast = parseDocumentAst(cellAst({ plainText: "Rok" }));
    if (ast === null) {
      throw new Error("expected a document AST");
    }
    const block = ast.blocks[0];
    if (block?.type !== "table") {
      throw new Error("expected a table block");
    }
    const noted = {
      ...ast,
      blocks: [
        {
          ...block,
          note: { type: "footnote", label: "5", noteId: "fn-5" },
        },
      ],
    } satisfies DocumentAst;

    expect(isDocumentAst(noted)).toBe(true);
    expect(parseDocumentAst(JSON.stringify(noted))).toEqual(noted);
  });
});

describe("multi-paragraph footnotes", () => {
  /** `undefined` stands for a body paragraph between notes. */
  const noteAst = (
    notes: readonly (ParagraphNote | undefined)[],
  ): DocumentAst => ({
    ...documentAst,
    blocks: notes.map((note, index) => ({
      id: `fn${String(index)}`,
      anchorId: `_ftn${String(index)}`,
      type: "paragraph",
      ...(note === undefined ? {} : { note }),
      inlines: [{ type: "text", text: "Note" }],
      plainText: "Note",
    })),
  });

  test("parts of one note share a noteId and repeat the label", () => {
    const stored = noteAst([
      { type: "footnote", label: "1", noteId: "n1" },
      { type: "footnote", label: "1", noteId: "n1" },
    ]);
    expect(isDocumentAst(stored)).toBe(true);
    expect(parseDocumentAst(JSON.stringify(stored))).toEqual(stored);
  });

  test("a note complete by itself carries no noteId", () => {
    const stored = noteAst([{ type: "footnote", label: "1" }]);
    expect(isDocumentAst(stored)).toBe(true);
    expect(parseDocumentAst(JSON.stringify(stored))).toEqual(stored);
  });

  test("a writer cannot put two labels under one adjacent noteId; a reader still serves it", () => {
    const stored = noteAst([
      { type: "footnote", label: "1", noteId: "n1" },
      { type: "footnote", label: "2", noteId: "n1" },
    ]);
    expect(isDocumentAst(stored)).toBe(false);
    expect(parseDocumentAst(JSON.stringify(stored))).toEqual(stored);
  });

  test("the same noteId in two separate runs is two notes, each free to be labelled", () => {
    const stored = noteAst([
      { type: "footnote", label: "1", noteId: "n1" },
      undefined,
      { type: "footnote", label: "2", noteId: "n1" },
    ]);
    expect(isDocumentAst(stored)).toBe(true);
  });

  test("a table between note paragraphs keeps the note label invariant", () => {
    const stored = {
      ...documentAst,
      blocks: [
        {
          id: "fn-first",
          anchorId: "fn-first-anchor",
          type: "paragraph",
          note: { type: "footnote", label: "1", noteId: "n1" },
          inlines: [{ type: "text", text: "First part" }],
          plainText: "First part",
        },
        {
          id: "fn-table",
          anchorId: "fn-table-anchor",
          type: "table",
          note: { type: "footnote", label: "2", noteId: "n1" },
          rows: [
            [{ inlines: [{ type: "text", text: "Data" }], plainText: "Data" }],
          ],
          plainText: "Data",
        },
      ],
    };

    expect(isDocumentAst(stored)).toBe(false);
  });
});

describe("persisted kinds outside the declared sets", () => {
  const astWith = (blocks: readonly unknown[]) => ({
    ...documentAst,
    blocks,
  });

  /** No `plainText`, so each assertion below reads the text the persisted
   * reader rebuilt from the inlines it managed to keep. */
  const paragraphWith = (inlines: readonly unknown[]) => ({
    id: "p1",
    anchorId: "p-1",
    type: "paragraph",
    inlines,
  });

  test("an unknown inline container keeps the text its children carried", () => {
    const parsed = parseDocumentAst(
      astWith([
        paragraphWith([
          { type: "text", text: "before " },
          {
            type: "small-caps",
            children: [
              { type: "text", text: "THE " },
              { type: "bold", children: [{ type: "text", text: "COURT" }] },
            ],
          },
          { type: "text", text: " after" },
        ]),
      ]),
    );
    expect(parsed?.blocks.at(0)?.plainText).toBe("before THE COURT after");
  });

  test("an unknown inline leaf keeps its own text", () => {
    const parsed = parseDocumentAst(
      astWith([paragraphWith([{ type: "marginal-note", text: "note" }])]),
    );
    expect(parsed?.blocks.at(0)?.plainText).toBe("note");
  });

  test("an unknown inline carrying nothing is dropped", () => {
    const parsed = parseDocumentAst(
      astWith([
        paragraphWith([
          { type: "text", text: "kept" },
          { type: "ornament", weight: 3 },
        ]),
      ]),
    );
    expect(parsed?.blocks.at(0)?.plainText).toBe("kept");
  });

  test("an unknown inline nested inside a declared one still degrades", () => {
    const parsed = parseDocumentAst(
      astWith([
        paragraphWith([
          { type: "bold", children: [{ type: "small-caps", text: "COURT" }] },
        ]),
      ]),
    );
    expect(parsed?.blocks.at(0)?.plainText).toBe("COURT");
  });

  test("a malformed declared inline is still a parse failure", () => {
    expect(parseDocumentAst(astWith([paragraphWith([{ type: "bold" }])]))).toBe(
      null,
    );
  });

  test("an unknown block is kept as an unread paragraph with its text and identity", () => {
    const parsed = parseDocumentAst(
      astWith([
        {
          id: "x1",
          anchorId: "x-1",
          type: "sidebar",
          inlines: [
            { type: "text", text: "Poznámka " },
            { type: "small-caps", text: "SÚDU" },
          ],
        },
        documentAst.blocks[1],
      ]),
    );
    const kept = parsed?.blocks.at(0);
    expect(kept).toEqual({
      id: "x1",
      anchorId: "x-1",
      type: "paragraph",
      role: "unknown",
      storedType: "sidebar",
      inlines: [{ type: "text", text: "Poznámka SÚDU" }],
      plainText: "Poznámka SÚDU",
    });
    expect(kept === undefined ? false : isUnreadBlock(kept)).toBe(true);
    expect(parsed?.blocks.map((block) => block.id)).toEqual(["x1", "p1"]);
    // What the reader keeps is a document a writer could persist as is.
    expect(parsed === null ? false : isDocumentAst(parsed)).toBe(true);
  });

  test("an unknown block's text is read from cells, nested parts or a string", () => {
    const parsed = parseDocumentAst(
      astWith([
        {
          id: "g1",
          anchorId: "g-1",
          type: "grid",
          rows: [
            [
              { inlines: [{ type: "text", text: "Sud" }] },
              { plainText: "Krajský súd" },
            ],
            [{ inlines: [{ type: "text", text: "Rok" }] }, { text: "2021" }],
          ],
        },
        {
          id: "l1",
          anchorId: "l-1",
          type: "list",
          items: [
            { inlines: [{ type: "text", text: "a) prvý" }] },
            { children: [{ plainText: "b) druhý" }] },
          ],
        },
        { anchorId: "s-1", type: "sidebar", plainText: "Bočný text" },
        { type: "rule" },
      ]),
    );
    expect(
      parsed?.blocks.map(({ anchorId, id, plainText }) => [
        id,
        anchorId,
        plainText,
      ]),
    ).toEqual([
      ["g1", "g-1", "Sud\tKrajský súd\nRok\t2021"],
      ["l1", "l-1", "a) prvý\nb) druhý"],
      ["s-1", "s-1", "Bočný text"],
      ["unread-4", "unread-4", ""],
    ]);
  });

  test("a kept unknown block that repeats an identity is re-keyed like any block", () => {
    const parsed = parseDocumentAst(
      astWith([
        { ...paragraphWith([{ type: "text", text: "first" }]) },
        { id: "p1", anchorId: "p-1", type: "sidebar", text: "second" },
      ]),
    );
    expect(parsed?.blocks.map(({ anchorId, id }) => [id, anchorId])).toEqual([
      ["p1", "p-1"],
      ["p1-2", "p-1-2"],
    ]);
  });

  test("a malformed block of a declared type is still a parse failure", () => {
    expect(
      parseDocumentAst(
        astWith([{ id: "h1", anchorId: "h-1", type: "heading" }]),
      ),
    ).toBe(null);
  });

  test("the canonical guard rejects both, so a writer cannot persist them", () => {
    expect(
      isDocumentAst(
        astWith([
          {
            ...paragraphWith([{ type: "small-caps", children: [] }]),
            plainText: "",
          },
        ]),
      ),
    ).toBe(false);
    expect(
      isDocumentAst(
        astWith([
          { id: "x1", anchorId: "x-1", type: "sidebar", plainText: "" },
        ]),
      ),
    ).toBe(false);
  });

  test("reports each degradation by kind", () => {
    expect(
      persistedAstDegradations(
        astWith([
          { id: "x1", type: "sidebar" },
          paragraphWith([
            { type: "small-caps", children: [] },
            { type: "small-caps", children: [] },
            { type: "ornament" },
          ]),
          {
            id: "t1",
            type: "table",
            rows: [[{ inlines: [{ type: "ruby", text: "r" }] }]],
          },
        ]),
      ),
    ).toEqual([
      { kind: "block-type", blockId: "x1", type: "sidebar" },
      { kind: "inline-type", blockId: "p1", type: "small-caps" },
      { kind: "inline-type", blockId: "p1", type: "ornament" },
      { kind: "inline-type", blockId: "t1", type: "ruby" },
    ]);
  });
});

describe("persisted block identities that repeat", () => {
  /** A decision title set over two lines, each read as the title heading:
   * the shape a parser wrote before identities were checked. */
  const titleLine = (id: string, text: string) => ({
    id,
    anchorId: "h-title",
    type: "heading",
    level: 1,
    role: "decision-title",
    inlines: [{ type: "text", text }],
  });
  const splitTitle = {
    ...documentAst,
    blocks: [
      titleLine("b1", "ROZSUDOK V MENE"),
      titleLine("b2", "SLOVENSKEJ REPUBLIKY"),
      { ...documentAst.blocks[1], id: "b3", anchorId: "p1" },
    ],
  };

  test("the persisted reader serves the document, the first block keeping its identity", () => {
    const parsed = parseDocumentAst(splitTitle);
    expect(parsed?.blocks.map(({ anchorId, id }) => [id, anchorId])).toEqual([
      ["b1", "h-title"],
      ["b2", "h-title-2"],
      ["b3", "p1"],
    ]);
    expect(parsed?.blocks.map(({ plainText }) => plainText)).toEqual([
      "ROZSUDOK V MENE",
      "SLOVENSKEJ REPUBLIKY",
      "Soud rozhodl...",
    ]);
    expect(parsed === null ? false : isDocumentAst(parsed)).toBe(true);
  });

  test("a re-keyed identity never takes one another block already holds", () => {
    const parsed = parseDocumentAst({
      ...documentAst,
      blocks: [
        titleLine("b1", "A"),
        titleLine("b1", "B"),
        { ...titleLine("b1-2", "C"), anchorId: "h-title-2" },
      ],
    });
    expect(parsed?.blocks.map(({ anchorId, id }) => [id, anchorId])).toEqual([
      ["b1", "h-title"],
      ["b1-3", "h-title-3"],
      ["b1-2", "h-title-2"],
    ]);
  });

  test("the canonical guard still rejects them, so a writer must re-key first", () => {
    expect(isDocumentAst(splitTitle)).toBe(false);
    const parsed = parseDocumentAst(splitTitle);
    expect(parsed).not.toBeNull();
    if (parsed === null) {
      return;
    }
    const written = {
      ...parsed,
      blocks: withUniqueBlockIdentities(
        parsed.blocks.map((block, index) =>
          index === 1 ? { ...block, anchorId: "h-title" } : block,
        ),
      ),
    };
    expect(isDocumentAst(written)).toBe(true);
  });

  test("blocks whose identities are already unique come back unchanged", () => {
    const blocks: readonly Block[] = documentAst.blocks;
    const unique = withUniqueBlockIdentities(blocks);
    expect(unique).toEqual([...blocks]);
    for (const [index, block] of unique.entries()) {
      expect(blocks.at(index)).toBe(block);
    }
  });

  test("reports each repeated identity, once per re-keyed block", () => {
    expect(persistedAstDegradations(splitTitle)).toEqual([
      {
        kind: "block-identity",
        blockId: "b2",
        field: "anchorId",
        value: "h-title",
      },
    ]);
    expect(persistedAstDegradations(documentAst)).toEqual([]);
  });

  test("invariant: the persisted reader always yields unique identities", () => {
    const anchors = ["a", "a-2", "b", "a", "b", "a-3", "a"];
    const parsed = parseDocumentAst({
      ...documentAst,
      blocks: anchors.map((anchor, index) => ({
        ...titleLine(index % 2 === 0 ? "x" : `y${String(index)}`, anchor),
        anchorId: anchor,
      })),
    });
    expect(parsed).not.toBeNull();
    const ids = parsed?.blocks.map(({ id }) => id) ?? [];
    const anchorIds = parsed?.blocks.map(({ anchorId }) => anchorId) ?? [];
    expect(new Set(ids).size).toBe(anchors.length);
    expect(new Set(anchorIds).size).toBe(anchors.length);
    expect(parsed?.blocks.map(({ plainText }) => plainText)).toEqual(anchors);
  });
});

describe("head matter ordering", () => {
  const paragraph = (role: ParagraphRole, id: string) => ({
    id,
    anchorId: id,
    type: "paragraph" as const,
    role,
    plainText: id,
    inlines: [{ type: "text" as const, text: id }],
  });

  describe("stored document validation", () => {
    const body = paragraph("holding", "body");
    const late = paragraph("apparatus", "late");
    test.each([
      ["wrong field type", [{ ...body, plainText: 42 }, late]],
      [
        "missing required field",
        [
          {
            id: "body",
            type: "paragraph",
            anchorId: "body",
            plainText: "body",
          },
          late,
        ],
      ],
      ["duplicate anchor", [body, { ...late, anchorId: body.anchorId }]],
      [
        "inconsistent footnote labels",
        [
          body,
          late,
          ...["1", "2"].map((label) => ({
            ...paragraph("unknown", label),
            note: { type: "footnote", label, noteId: "shared" },
          })),
        ],
      ],
      ["no content", []],
    ] as const)("a stored tree rejects %s", (_, blocks) => {
      expect(hasReadableAst({ ...documentAst, blocks })).toBe(false);
    });
  });

  test("nested editions round-trip and restart head matter order", () => {
    const first = {
      sourceRowId: "12",
      blocks: [
        paragraph("headnotes", "caption"),
        paragraph("holding", "order"),
      ],
    };
    const second = {
      sourceRowId: "13",
      blocks: [paragraph("summary", "note")],
    };
    const blocks = [paragraph("argumentation", "primary")];
    const ast: DocumentAst = {
      ...documentAst,
      blocks,
      furtherEditions: [first, second],
    };
    expect(isDocumentAst(ast)).toBe(true);
    const read = parseDocumentAst(omitDerivablePlainText(ast));
    expect(read).toEqual(ast);
    expect(documentParts(read ?? ast)).toEqual({
      primary: blocks,
      editions: [first, second],
    });
    for (const furtherEditions of [
      [],
      [first, first],
      [first, { ...second, sourceRowId: "12" }],
      [{ ...first, blocks: [] }],
      [{ ...first, blocks }],
      [
        {
          ...first,
          blocks: [{ ...paragraph("holding", "other"), anchorId: "primary" }],
        },
      ],
    ]) {
      const bad = { ...ast, furtherEditions };
      expect(isDocumentAst(bad)).toBe(false);
      expect(parseDocumentAst(bad)).toBeNull();
    }
    const late = {
      ...ast,
      furtherEditions: [
        { ...first, blocks: first.blocks.concat(second.blocks) },
      ],
    };
    expect(isDocumentAst(late)).toBe(false);
    expect(parseDocumentAst(late)).toEqual(late);
    expect(headMatterOrderDegradations(late)).toEqual([
      { kind: "head-matter-order", blockId: "note" },
    ]);
  });

  for (const role of APPARATUS_ROLES) {
    test(`${role} cannot be written to interrupt or follow any substantive body role`, () => {
      for (const bodyRole of [
        "argumentation",
        "holding",
        "dissent",
        "closing",
        "signature",
        "unknown",
      ] as const) {
        const head = paragraph(role, "head");
        const body = paragraph(bodyRole, "body");
        const invalid = {
          ...documentAst,
          blocks: [head, body, { ...head, id: "late", anchorId: "late" }],
        };
        expect(headMatterPrecedesBody([head, body])).toBe(true);
        expect(headMatterPrecedesBody(invalid.blocks)).toBe(false);
        expect(isDocumentAst(invalid)).toBe(false);
        // A row stored before the rule reads in its stored order.
        for (const stored of [invalid, JSON.stringify(invalid)]) {
          const read = parseDocumentAst(stored);
          expect(read?.blocks.map(({ id }) => id)).toEqual([
            "head",
            "body",
            "late",
          ]);
          expect(headMatterOrderDegradations(read ?? invalid)).toEqual([
            { kind: "head-matter-order", blockId: "late" },
          ]);
        }
      }
    });
  }

  test("section headings and unroled text start the body; participants and notes do not become head matter", () => {
    const head = paragraph("apparatus", "head");
    const body: Block = { ...paragraph("unknown", "body"), role: undefined };
    const heading: Block = {
      id: "section",
      anchorId: "section",
      type: "heading",
      role: "section-heading",
      level: 2,
      inlines: [],
      plainText: "Reasons",
    };
    expect(headMatterPrecedesBody([heading, head])).toBe(false);
    const publisherHeading = { ...heading, role: "publisher-heading" } as const;
    expect(headMatterPrecedesBody([publisherHeading, head, body])).toBe(true);
    expect(headMatterPrecedesBody([body, publisherHeading])).toBe(false);
    expect(
      headMatterPrecedesBody([
        {
          id: "table",
          anchorId: "table",
          type: "table",
          rows: [],
          plainText: "",
        },
        head,
      ]),
    ).toBe(false);
    expect(headMatterPrecedesBody([body, head])).toBe(false);
    expect(
      headMatterPrecedesBody([paragraph("counsel", "counsel"), head, body]),
    ).toBe(true);
    expect(
      headMatterPrecedesBody([
        body,
        { ...head, type: "paragraph", note: { type: "footnote", label: "1" } },
      ]),
    ).toBe(true);
    expect(
      headMatterPrecedesBody([body, paragraph("publisher-note", "publisher")]),
    ).toBe(true);
  });
});

test("wire reads retain the original projection across spacing revisions", () => {
  const text = "Text x y z q text";
  const sparse = {
    ...documentAst,
    blocks: [
      {
        type: "paragraph",
        id: "p1",
        anchorId: "p-1",
        inlines: [{ type: "text", text }],
      },
    ],
  };
  const old = parseDocumentAst(sparse);
  expect(old?.blocks.at(0)?.plainText).toBe("Text xyzq text");
  if (old === null) {
    return;
  }
  for (const ast of [old, withProjectedPlainText(old)]) {
    expect(parseDocumentAst(omitDerivablePlainText(ast))).toEqual(ast);
  }
  const nalus = withProjectedPlainText({
    ...old,
    source: { ...old.source, system: "nalus.usoud.cz" },
  });
  expect(nalus.blocks.at(0)?.plainText).toBe("Text x y z q text");
});

test("a saved block is read by its own saved text, however often it is drawn", () => {
  const inlines: Inline[] = [{ type: "text", text: "Text x y z q text" }];
  const joined = { inlines, plainText: "Text xyzq text" };
  const apart = { inlines, plainText: "Text x y z q text" };
  for (const [block, reading] of [
    [joined, "published"],
    [apart, "word-evidence"],
    [apart, "word-evidence"],
    [joined, "published"],
  ] as const) {
    expect(blockSpacingReading(block)).toEqual({
      reading,
      plainText: block.plainText,
    });
  }
});
