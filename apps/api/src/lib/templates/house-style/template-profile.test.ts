import { describe, expect, test } from "bun:test";

import {
  inferTemplateProfile,
  parseTemplateProfile,
  validateTemplateProfile,
} from "@/api/lib/templates/house-style/template-profile";
import {
  ANNEX_LIST,
  contractTemplate,
  LETTERHEAD,
  OUTLINE_LIST,
  templateWithAnnexOutline,
} from "@/api/lib/templates/house-style/template.test-helpers";

describe("inferTemplateProfile", () => {
  test("reads the outline list into heading, clause, letter and roman roles", () => {
    const { roles, spareLevels } = inferTemplateProfile(contractTemplate());
    expect(roles.articleHeading).toMatchObject({
      styleId: "Article",
      numbering: {
        numId: OUTLINE_LIST,
        ilvl: 0,
        numFmt: "decimal",
        lvlText: "Art. %1",
      },
    });
    expect(roles.clause1?.numbering).toMatchObject({ ilvl: 1 });
    expect(roles.clause2?.numbering).toMatchObject({ ilvl: 2 });
    expect(roles.clause3).toBeNull();
    expect(roles.letter?.numbering).toMatchObject({
      ilvl: 3,
      numFmt: "lowerLetter",
      lvlText: "%4)",
    });
    expect(roles.roman?.numbering).toMatchObject({ ilvl: 4 });
    // Levels no style uses are free to print what the roles' levels do not.
    expect(spareLevels.map(({ ilvl }) => ilvl)).toEqual([5, 6, 7, 8]);
  });

  test("an outline of styles named for annexes, in a list of its own, is the annexes' outline", () => {
    // The plain template has one outline and none for annexes.
    expect(inferTemplateProfile(contractTemplate()).annexRoles).toBeUndefined();

    const template = templateWithAnnexOutline();
    const profile = inferTemplateProfile(template);
    expect(profile.roles.articleHeading?.styleId).toBe("Article");
    expect(profile.annexRoles?.articleHeading).toMatchObject({
      styleId: "AnnexArticle",
      numbering: { numId: ANNEX_LIST, ilvl: 0, lvlText: "%1." },
    });
    // Its clause style names another list of the same definition: the
    // clauses count with their heading, in the heading's list.
    expect(profile.annexRoles?.clause1).toMatchObject({
      styleId: "AnnexClause",
      numbering: { numId: ANNEX_LIST, ilvl: 1 },
    });
    expect(validateTemplateProfile(profile, template)).toEqual([]);
    expect(parseTemplateProfile(structuredClone(profile)).unwrap()).toEqual(
      profile,
    );
    // A target of the annexes' outline that names what the template lacks
    // is an error, as a role's is.
    expect(
      validateTemplateProfile(
        {
          ...profile,
          annexRoles: {
            ...profile.annexRoles,
            ...(profile.annexRoles?.clause1 === undefined
              ? {}
              : {
                  clause1: {
                    ...profile.annexRoles.clause1,
                    styleId: "Missing",
                  },
                }),
          },
        },
        template,
      ),
    ).toContainEqual({
      severity: "error",
      code: "unknownStyle",
      role: "clause1",
    });

    // A second list whose styles are not named for annexes is no outline
    // of theirs.
    const unnamed = templateWithAnnexOutline();
    for (const style of unnamed.styles) {
      if (style.styleId === "AnnexArticle") {
        style.name = "Level one";
      }
    }
    expect(inferTemplateProfile(unnamed).annexRoles).toBeUndefined();
  });

  test("reads the page of the section the body stands in", () => {
    const section = {
      index: 0,
      start: "nextPage" as const,
      orientation: "portrait" as const,
      size: { width: 11_906, height: 16_838 },
      margins: { top: 1417, right: 1134, bottom: 1417, left: 1701 },
      columns: 1,
    };
    const profile = inferTemplateProfile({
      ...contractTemplate(),
      sections: [section],
    });
    expect(profile.page).toEqual({
      width: 11_906,
      height: 16_838,
      margins: { top: 1417, right: 1134, bottom: 1417, left: 1701 },
    });
    expect(parseTemplateProfile(structuredClone(profile)).unwrap()).toEqual(
      profile,
    );
    // A section that states no size gives no page.
    expect(
      inferTemplateProfile({
        ...contractTemplate(),
        sections: [{ ...section, size: { width: null, height: null } }],
      }),
    ).not.toHaveProperty("page");
  });

  test("unnumbered text takes the indent style set where its clause's text starts", () => {
    const template = contractTemplate();
    const clauseText = 2 * 567;
    const indent = template.styles.find(({ styleId }) => styleId === "Indent");
    if (indent === undefined) {
      throw new Error("the template has an indent style");
    }
    // Two styles named for indented text; the deeper one comes first and
    // the sample uses it.
    template.styles = [
      {
        ...indent,
        styleId: "IndentDeep",
        name: "Body indent deep",
        indentLeft: 2 * clauseText,
      },
      ...template.styles.map((style) =>
        style === indent ? { ...style, indentLeft: clauseText } : style,
      ),
    ];
    const deep = template.blocks.map((block) =>
      block.styleId === "Indent"
        ? { ...block, styleId: "IndentDeep", styleName: "Body indent deep" }
        : block,
    );
    expect(
      inferTemplateProfile({ ...template, blocks: deep }).roles.continuation,
    ).toMatchObject({ styleId: "Indent", indentLeft: clauseText });

    // Without a style at that place, the sample's style stays the one.
    const without = {
      ...template,
      styles: template.styles.filter(({ styleId }) => styleId !== "Indent"),
      blocks: deep,
    };
    expect(inferTemplateProfile(without).roles.continuation?.styleId).toBe(
      "IndentDeep",
    );
  });

  test("entries of a filled table of contents do not make their style the annex heading's", () => {
    const template = contractTemplate();
    // More contents entries name annexes than the sample has annex headings.
    const entry = template.blocks.find(({ id }) => id === "p6");
    if (entry === undefined) {
      throw new Error("the sample has a contents entry");
    }
    const entries = ["p90", "p91"].map((id, index) => ({
      ...entry,
      id,
      text: `Annex ${String(index + 2)}\t${String(index + 5)}`,
    }));
    const filled = { ...template, blocks: [...entries, ...template.blocks] };
    expect(inferTemplateProfile(filled).roles.annexHeading).toMatchObject({
      styleId: "Annex",
    });
  });

  test("reads unnumbered roles from style names and the sample text", () => {
    const { roles, annex, headings } = inferTemplateProfile(contractTemplate());
    expect(roles.title).toMatchObject({
      styleId: "Title",
      evidence: ["styleName", "sample"],
    });
    expect(roles.body?.styleId).toBe("Body");
    expect(roles.continuation?.styleId).toBe("Indent");
    // The numbered style heads a party; its details are written in the
    // style of the sample's detail lines.
    expect(roles.party).toMatchObject({ styleId: "Indent", numbering: null });
    expect(inferTemplateProfile(contractTemplate()).partyHead).toMatchObject({
      styleId: "Party",
      numbering: { ilvl: 0, lvlText: "%1." },
    });
    expect(roles.recital?.numbering).toMatchObject({ numFmt: "upperLetter" });
    expect(roles.signature?.styleId).toBe("Signature");
    expect(roles.annexHeading).toMatchObject({
      styleId: "Annex",
      numbering: null,
    });
    expect(roles.bullet).toBeNull();
    expect(annex).toEqual({ numbering: "field" });
    expect(headings).toEqual({ article: "sameLine", annex: "lineBreak" });
    // The sample runs from its front matter into its first article; a
    // sample with a page break in between starts a page there.
    const template = contractTemplate();
    expect(inferTemplateProfile(template).frontMatterEndsPage).toBe(false);
    const article = template.blocks.findIndex(
      ({ styleId }) => styleId === roles.articleHeading?.styleId,
    );
    expect(article).toBeGreaterThan(0);
    expect(
      inferTemplateProfile({
        ...template,
        blocks: template.blocks.map((block, position) =>
          position === article ? { ...block, pageBreakBefore: true } : block,
        ),
      }).frontMatterEndsPage,
    ).toBe(true);
  });

  test("a contents field is kept with its caption, with sample entries or without", () => {
    // The engine writes a kept field without the entries it caches.
    const filled = inferTemplateProfile(contractTemplate());
    expect(filled.regions.contents).toEqual(["p4", "p5", "p6", "p7"]);
    expect(filled.regions.keepBefore).toEqual([]);
    expect(filled.regions.filler).not.toContain("p5");

    const empty = inferTemplateProfile(contractTemplate({ contents: "empty" }));
    // The caption goes with the field, and the field is kept whole.
    expect(empty.regions.contents).toEqual(["p4", "p5", "p6", "p7"]);
    expect(empty.regions.filler).not.toContain("p5");

    // A short line above the field that does not name the contents is
    // sample text of something else and is not kept with it.
    const uncaptioned = contractTemplate({ contents: "empty" });
    const above = uncaptioned.blocks.find(({ id }) => id === "p4");
    if (above !== undefined) {
      above.text = "[company name]";
    }
    expect(inferTemplateProfile(uncaptioned).regions.contents).toEqual([
      "p5",
      "p6",
      "p7",
    ]);
  });

  test("the styles a kept contents field collects from are read off its code", () => {
    const withCode = (instruction: string | undefined) => {
      const template = contractTemplate({ contents: "empty" });
      for (const field of template.fields) {
        if (field.kind === "TOC" && instruction !== undefined) {
          field.instruction = instruction;
        }
      }
      return inferTemplateProfile(template).contentsStyles;
    };
    // Styles by name, with the separator of the machine that wrote them.
    expect(
      withCode(String.raw` TOC \h \z \t "Heading article;1;Annex heading;2" `),
    ).toEqual(["Article", "Annex"]);
    expect(withCode(String.raw`TOC \t "heading ARTICLE,1"`)).toEqual([
      "Article",
    ]);
    // The built-in headings of a range: this template has none.
    expect(withCode(String.raw`TOC \o "1-3" \h`)).toEqual([]);
    // A style of the template's own with an outline level in the range
    // is collected as a built-in heading of that level is.
    const outlined = contractTemplate({ contents: "empty" });
    for (const field of outlined.fields) {
      if (field.kind === "TOC") {
        field.instruction = String.raw`TOC \o "1-3" \h`;
      }
    }
    for (const style of outlined.styles) {
      if (style.styleId === "Article") {
        style.outlineLvl = 0;
      }
      if (style.styleId === "Roman") {
        style.outlineLvl = 4;
      }
    }
    expect(inferTemplateProfile(outlined).contentsStyles).toEqual(["Article"]);
    // A field whose code is not known says nothing.
    expect(withCode(undefined)).toBeUndefined();

    // Built-in headings by level, and with \u the styles that state an
    // outline level.
    const headed = contractTemplate({ contents: "empty" });
    for (const field of headed.fields) {
      if (field.kind === "TOC") {
        field.instruction = String.raw`TOC \o "1-2" \u`;
      }
    }
    for (const style of headed.styles) {
      if (style.styleId === "Article") {
        style.name = "heading 2";
      }
      if (style.styleId === "Annex") {
        style.name = "heading 3";
      }
      if (style.styleId === "Clause1") {
        style.outlineLvl = 1;
      }
    }
    expect(inferTemplateProfile(headed).contentsStyles).toEqual([
      "Article",
      "Clause1",
    ]);
    // A template that keeps no contents collects nothing.
    const without = contractTemplate({ contents: "empty" });
    without.fields = without.fields.filter(({ kind }) => kind !== "TOC");
    expect(inferTemplateProfile(without).contentsStyles).toBeUndefined();
  });

  test("a contents field that ends in the next heading's paragraph keeps that heading out of the contents", () => {
    const template = contractTemplate();
    const blocks = template.blocks.map((block) =>
      block.id === "p7"
        ? {
            ...block,
            text: "Definitions",
            styleId: "Article",
            styleName: "Heading article",
          }
        : block,
    );
    const tailed = { ...template, blocks };
    const profile = inferTemplateProfile(tailed);
    expect(profile.regions.contents).toEqual(["p4", "p5", "p6"]);
    expect(profile.regions.filler).toContain("p7");
    // The field kept without its last block is no field kept in part.
    expect(validateTemplateProfile(profile, tailed)).toEqual([]);
    // An empty last paragraph of the field stays with the contents.
    expect(inferTemplateProfile(template).regions.contents).toEqual([
      "p4",
      "p5",
      "p6",
      "p7",
    ]);
  });

  test("a heading style that starts a page says so in the health", () => {
    const template = contractTemplate();
    const paged = {
      ...template,
      styles: template.styles.map((style) =>
        style.styleId === "Article"
          ? { ...style, pageBreakBefore: true }
          : style,
      ),
    };
    const profile = inferTemplateProfile(paged);
    expect(profile.health).toContainEqual({
      kind: "headingStartsPage",
      role: "articleHeading",
      styleId: "Article",
    });
    expect(parseTemplateProfile(structuredClone(profile)).unwrap()).toEqual(
      profile,
    );
    expect(
      inferTemplateProfile(template).health?.some(
        ({ kind }) => kind === "headingStartsPage",
      ),
    ).toBe(false);
  });

  test("a table in front of the sample is kept; sample parties and signatures are slots", () => {
    const { regions, slots } = inferTemplateProfile(
      contractTemplate({ front: LETTERHEAD }),
    );
    expect(regions.keepBefore).toEqual(["t90"]);
    expect(slots.party).toEqual({ blockIds: ["p3"] });
    expect(slots.signature).toEqual({ blockIds: ["t13"] });
  });

  test("a filled document's prose, headings and tables below them are no letterhead", () => {
    const prose = "The parties agree as follows. ".repeat(8);
    const signatures = { id: "t95", cells: ["p96"] };
    const signer = {
      id: "p96",
      text: "Signed for the Supplier",
      styleId: "Normal",
    };
    // Prose in front of a later table: only the letterhead above it is kept.
    const withProse = inferTemplateProfile(
      contractTemplate({
        front: [
          ...LETTERHEAD,
          { id: "p93", text: prose, styleId: "Normal" },
          signatures,
          signer,
        ],
      }),
    );
    expect(withProse.regions.keepBefore).toEqual(["t90"]);
    // A heading the template writes in its article style, even without a
    // number, starts the body as well.
    const withHeading = inferTemplateProfile(
      contractTemplate({
        front: [
          ...LETTERHEAD,
          { id: "p93", text: "Definitions", styleId: "Article" },
          signatures,
          signer,
        ],
      }),
    );
    expect(withHeading.regions.keepBefore).toEqual(["t90"]);
    expect(withHeading.regions.filler).toContain("t95");
  });

  test("a template that shows no heading or clause style in use says so in its health", () => {
    const template = contractTemplate();
    // A filled document: its styles carry no list, its numbers are typed.
    const filled = {
      ...template,
      styles: template.styles.map((style) => ({ ...style, numPr: null })),
      blocks: template.blocks.map((block) => ({
        ...block,
        label: null,
        numbering: null,
      })),
    };
    const profile = inferTemplateProfile(filled);
    expect(profile.health?.at(0)).toEqual({
      kind: "rolesNotRead",
      roles: ["articleHeading", "clause1"],
    });
    expect(parseTemplateProfile(structuredClone(profile)).unwrap()).toEqual(
      profile,
    );
    expect(
      inferTemplateProfile(template).health?.some(
        ({ kind }) => kind === "rolesNotRead",
      ),
    ).toBe(false);
  });

  test("a template that ends with sections after its body's says so in its health", () => {
    const template = contractTemplate();
    // The signature table and the annex stand in a section of their own.
    const sectioned = {
      ...template,
      blocks: template.blocks.map((block) =>
        ["t13", "p14", "p15", "p16"].includes(block.id)
          ? { ...block, sectionIndex: 1 }
          : block,
      ),
    };
    const profile = inferTemplateProfile(sectioned);
    expect(profile.health).toContainEqual({
      kind: "lastSectionNotBody",
      bodySection: 0,
      lastSection: 1,
    });
    // The output is built from the body's section.
    expect(profile.bodySection).toBe(0);
    expect(parseTemplateProfile(structuredClone(profile)).unwrap()).toEqual(
      profile,
    );
    expect(
      inferTemplateProfile(template).health?.some(
        ({ kind }) => kind === "lastSectionNotBody",
      ),
    ).toBe(false);
    expect(inferTemplateProfile(template).bodySection).toBeUndefined();
  });

  test("fields that prompt or change on open are frozen, the rest stay live", () => {
    const { fields, fillerStrings } = inferTemplateProfile(contractTemplate());
    expect(fields.freezeKinds).toEqual(["FILLIN", "TIME"]);
    expect(fields.liveKinds).toEqual([
      "AUTONUMLGL",
      "FILENAME",
      "PAGE",
      "PAGEREF",
      "TOC",
    ]);
    expect(fillerStrings).toEqual(["[company name]", "[…]", "[name]"]);
  });

  test("is deterministic and survives storage", () => {
    const inspection = contractTemplate();
    const profile = inferTemplateProfile(inspection);
    expect(inferTemplateProfile(inspection)).toEqual(profile);
    const stored: unknown = structuredClone(profile);
    expect(parseTemplateProfile(stored).unwrap()).toEqual(profile);
    expect(
      parseTemplateProfile({ ...profile, roles: { body: null } }).isErr(),
    ).toBe(true);
    // A profile stored before headings without a number were read has no
    // such role; it reads back with none.
    const { heading: _heading, ...before } = profile.roles;
    expect(
      parseTemplateProfile({ ...profile, roles: before }).unwrap().roles
        .heading,
    ).toBeNull();
    // A style may reach into the margin: its indent is read back as it is.
    const { body } = profile.roles;
    if (body === null) {
      throw new Error("The contract template has a body style.");
    }
    const outdented = {
      ...profile,
      roles: { ...profile.roles, body: { ...body, indentLeft: -360 } },
    };
    expect(parseTemplateProfile(outdented).unwrap()).toEqual(outdented);
  });

  test("reads the cells of a kept letterhead: the addressee's sample lines, the date, the file number", () => {
    const template = contractTemplate({
      front: [
        { id: "t90", cells: ["p91", "p95"] },
        { id: "p91", text: "Company", styleId: "Normal" },
        { id: "p92", text: "Street 1", styleId: "Normal" },
        { id: "p93", text: "City", styleId: "Normal" },
        { id: "p94", text: "File number:", styleId: "Normal" },
        { id: "p95", text: "4 September 2026", styleId: "Normal" },
      ],
    });
    // The first cell holds the address and the file number, the second
    // the date.
    const blocks = template.blocks.map((block) =>
      block.id === "t90"
        ? {
            ...block,
            cells: [
              { row: 0, col: 0, blockIds: ["p91", "p92", "p93", "p94"] },
              { row: 0, col: 1, blockIds: ["p95"] },
            ],
          }
        : block,
    );
    const profile = inferTemplateProfile({ ...template, blocks });
    expect(profile.regions.keepBefore).toContain("t90");
    expect(profile.header).toEqual({
      addressee: ["p91", "p92", "p93"],
      date: "p95",
      reference: "p94",
    });
    // A date right under the address, in the same cell and with no label
    // in between, is the date and no line of the address.
    const stacked = contractTemplate({
      front: [
        { id: "t90", cells: ["p91"] },
        { id: "p91", text: "Company", styleId: "Normal" },
        { id: "p92", text: "Street 1", styleId: "Normal" },
        { id: "p93", text: "City", styleId: "Normal" },
        { id: "p94", text: "4 September 2026", styleId: "Normal" },
      ],
    });
    const oneCell = stacked.blocks.map((block) =>
      block.id === "t90"
        ? {
            ...block,
            cells: [{ row: 0, col: 0, blockIds: ["p91", "p92", "p93", "p94"] }],
          }
        : block,
    );
    expect(
      inferTemplateProfile({ ...stacked, blocks: oneCell }).header,
    ).toMatchObject({ addressee: ["p91", "p92", "p93"], date: "p94" });
    expect(parseTemplateProfile(structuredClone(profile)).unwrap()).toEqual(
      profile,
    );
    // A template that keeps no table in front has no such cells.
    expect(inferTemplateProfile(contractTemplate()).header).toBeUndefined();
  });

  test("reads the fields a kept header names beside an empty cell", () => {
    const rows = [
      ["From:", ""],
      ["To:", ""],
      ["Subject:", ""],
      // No field of the set, a field named twice, a cell that is not empty.
      ["File number:", ""],
      ["Date:", ""],
      ["Date:", ""],
      ["Cc:", "Records"],
    ];
    const ids = rows.map((_, row) => [
      `p${String(100 + row * 2)}`,
      `p${String(101 + row * 2)}`,
    ]);
    const template = contractTemplate({
      front: [
        { id: "t90", cells: ids.flat() },
        ...rows.flatMap(([name, value], row) => [
          { id: ids[row]?.[0] ?? "", text: name ?? "", styleId: "Normal" },
          { id: ids[row]?.[1] ?? "", text: value ?? "", styleId: "Normal" },
        ]),
      ],
    });
    const blocks = template.blocks.map((block) =>
      block.id === "t90"
        ? {
            ...block,
            cells: ids.flatMap(([name, value], row) => [
              { row, col: 0, blockIds: [name ?? ""] },
              { row, col: 1, blockIds: [value ?? ""] },
            ]),
          }
        : block,
    );
    const profile = inferTemplateProfile({ ...template, blocks });
    // A value cell that holds a picture is no empty cell.
    const pictured = inferTemplateProfile({
      ...template,
      blocks: blocks.map((block) =>
        block.id === "p101" ? { ...block, inlineObjects: 1 } : block,
      ),
    });
    expect(pictured.headerFields?.map(({ field }) => field)).toEqual([
      "to",
      "subject",
    ]);
    expect(profile.regions.keepBefore).toContain("t90");
    expect(profile.headerFields).toEqual([
      {
        field: "from",
        name: "From",
        labelBlockId: "p100",
        valueBlockId: "p101",
      },
      { field: "to", name: "To", labelBlockId: "p102", valueBlockId: "p103" },
      {
        field: "subject",
        name: "Subject",
        labelBlockId: "p104",
        valueBlockId: "p105",
      },
    ]);
    expect(parseTemplateProfile(structuredClone(profile)).unwrap()).toEqual(
      profile,
    );
    // The table that holds the fields' cells has to be kept, or the lines
    // the document states for them would be placed nowhere.
    const inspection = { ...template, blocks };
    expect(
      validateTemplateProfile(profile, inspection).filter(
        ({ code }) => code === "headerFieldNotKept",
      ),
    ).toEqual([]);
    expect(
      validateTemplateProfile(
        {
          ...profile,
          regions: {
            ...profile.regions,
            keepBefore: profile.regions.keepBefore.filter((id) => id !== "t90"),
          },
        },
        inspection,
      ).filter(({ code }) => code === "headerFieldNotKept"),
    ).toEqual(
      ["p101", "p103", "p105"].map((blockId) => ({
        severity: "error",
        code: "headerFieldNotKept",
        blockId,
      })),
    );
    expect(
      inferTemplateProfile(contractTemplate()).headerFields,
    ).toBeUndefined();
  });

  test("reads the style of a heading without a number: named for the preamble, in no list", () => {
    const template = contractTemplate();
    // The fixture's only style of that name numbers its recitals.
    expect(inferTemplateProfile(template).roles.heading).toBeNull();
    const body = template.styles.find(({ isDefault }) => isDefault);
    if (body === undefined) {
      throw new Error("fixture");
    }
    const withHeading = {
      ...template,
      styles: [
        ...template.styles,
        { ...body, styleId: "Preamble", name: "Preamble", isDefault: false },
      ],
    };
    const { roles } = inferTemplateProfile(withHeading);
    expect(roles.heading).toMatchObject({
      styleId: "Preamble",
      numbering: null,
    });
    expect(roles.recital?.styleId).toBe("Recital");
  });
});

describe("validateTemplateProfile", () => {
  const inspection = contractTemplate();
  const profile = inferTemplateProfile(inspection);

  test("an inferred profile fits its template", () => {
    expect(validateTemplateProfile(profile, inspection)).toEqual([]);
  });

  test("a profile of another template, or one naming what the template lacks, is an error", () => {
    const edited = {
      ...profile,
      templateSha256: "b".repeat(64),
      roles: {
        ...profile.roles,
        body: null,
        title: { ...profile.roles.title, styleId: "Gone" },
        clause1: {
          ...profile.roles.clause1,
          numbering: { ...profile.roles.clause1?.numbering, numId: 99 },
        },
      },
      regions: { ...profile.regions, keepBefore: ["p404"] },
    };
    const parsed = parseTemplateProfile(edited).unwrap();
    expect(
      validateTemplateProfile(parsed, inspection).map(
        ({ severity, code, role, blockId }) =>
          [severity, code, role ?? blockId ?? null] as const,
      ),
    ).toEqual([
      ["error", "templateMismatch", null],
      ["error", "missingBodyRole", "body"],
      ["error", "unknownStyle", "title"],
      ["error", "unknownListLevel", "clause1"],
      ["error", "unknownBlock", "p404"],
    ]);
  });

  test("a level whose format changed since the profile was confirmed is a warning", () => {
    const moved = contractTemplate();
    const outline = moved.numbering.abstractNums.at(-1);
    const first = outline?.levels.at(0);
    if (first !== undefined) {
      first.lvlText = "Article %1";
    }
    expect(validateTemplateProfile(profile, moved)).toEqual([
      { severity: "warning", code: "listLevelChanged", role: "articleHeading" },
    ]);
  });

  test("a field over several blocks kept in part is an error, in whichever region", () => {
    const empty = contractTemplate({ contents: "empty" });
    const kept = inferTemplateProfile(empty);
    const inContents = {
      ...kept,
      regions: { ...kept.regions, contents: ["p5", "p6"] },
    };
    const inFront = {
      ...kept,
      regions: { ...kept.regions, contents: [], keepBefore: ["p5"] },
    };
    // Whole, but placed with its end in front of its start.
    const outOfOrder = {
      ...kept,
      regions: { ...kept.regions, contents: ["p5"], keepBefore: ["p6", "p7"] },
    };
    for (const split of [inContents, inFront, outOfOrder]) {
      expect(validateTemplateProfile(split, empty)).toEqual([
        { severity: "error", code: "fieldKeptInPart", blockId: "p5" },
      ]);
    }
  });

  const listStyle = (styleId: string, numId: number, ilvl: number) => ({
    styleId,
    name: styleId,
    type: "paragraph" as const,
    basedOn: "Normal",
    numPr: { numId, ilvl },
    outlineLvl: null,
    alignment: null,
    isDefault: false,
  });
  const listLevel = (
    ilvl: number,
    numFmt: string,
    lvlText: string,
    pStyle: string | null,
  ) => ({
    ilvl,
    numFmt,
    lvlText,
    start: 1,
    pStyle,
    indent: { left: null, hanging: null, firstLine: null },
  });

  test("the outline is the list the sample text is written in, not the one with most levels", () => {
    const template = contractTemplate();
    // A schedule list with seven styled levels that the sample never uses.
    template.numbering.abstractNums.push({
      abstractNumId: 9,
      levels: [
        listLevel(0, "none", "", "SchTitle"),
        listLevel(1, "none", "", "SchSubtitle"),
        listLevel(2, "decimal", "%3.", "SchNumber1"),
        listLevel(3, "decimal", "%3.%4", "SchNumber2"),
        listLevel(4, "lowerLetter", "(%5)", "SchNumber3"),
        listLevel(5, "lowerRoman", "(%6)", "SchNumber4"),
        listLevel(6, "decimal", "(%7)", "SchNumber5"),
      ],
    });
    template.numbering.nums.push({ numId: 30, abstractNumId: 9 });
    template.styles.push(
      listStyle("SchTitle", 30, 0),
      listStyle("SchSubtitle", 30, 1),
      listStyle("SchNumber1", 30, 2),
      listStyle("SchNumber2", 30, 3),
      listStyle("SchNumber3", 30, 4),
      listStyle("SchNumber4", 30, 5),
      listStyle("SchNumber5", 30, 6),
    );
    const { roles } = inferTemplateProfile(template);
    expect(roles.articleHeading).toMatchObject({ styleId: "Article" });
    expect(roles.clause1).toMatchObject({ styleId: "Clause1" });
    expect(roles.letter).toMatchObject({ styleId: "Letter" });
  });

  test("a level that prints nothing binds no role", () => {
    const template = contractTemplate();
    const outline = template.numbering.abstractNums.at(-1);
    const top = outline?.levels.at(0);
    if (top !== undefined) {
      top.numFmt = "none";
      top.lvlText = "";
    }
    const { roles } = inferTemplateProfile(template);
    const numbered = Object.values(roles).flatMap((role) =>
      role?.numbering ? [role.numbering] : [],
    );
    expect(numbered.length).toBeGreaterThan(0);
    expect(numbered.filter(({ numFmt }) => numFmt === "none")).toEqual([]);
    // The article style keeps its role, without a list, and the levels
    // below it are still the outline's clause depths.
    expect(roles.articleHeading).toMatchObject({
      styleId: "Article",
      numbering: null,
    });
    expect(roles.clause1).toMatchObject({ styleId: "Clause1" });
    expect(roles.clause2).toMatchObject({ styleId: "Clause2" });
  });

  test("an outline of an unnumbered heading and one counted level keeps both roles", () => {
    const template = contractTemplate();
    const outline = template.numbering.abstractNums.at(-1);
    if (outline !== undefined) {
      outline.levels = [
        listLevel(0, "none", "", "Article"),
        listLevel(1, "decimal", "%2.", "Clause1"),
      ];
    }
    const outlined = new Set(["Clause2", "Letter", "Roman"]);
    const { roles } = inferTemplateProfile({
      ...template,
      styles: template.styles.filter(({ styleId }) => !outlined.has(styleId)),
      blocks: template.blocks.filter(
        ({ styleId }) => styleId === null || !outlined.has(styleId),
      ),
    });
    expect(roles.articleHeading).toMatchObject({
      styleId: "Article",
      numbering: null,
    });
    expect(roles.clause1?.numbering).toMatchObject({ ilvl: 1, lvlText: "%2." });
  });

  test("clause depths are levels in a row: a counted level further down is not the next depth", () => {
    const template = contractTemplate();
    const outline = template.numbering.abstractNums.at(-1);
    // `1.`, `1.1.`, `1.1.1.`, then a lettered and a roman level, then two
    // counted levels that name every counter above them.
    outline?.levels.splice(
      6,
      2,
      listLevel(6, "decimal", "%1.%2.%3.%4.%5.%6.%7", "Deep7"),
      listLevel(7, "decimal", "%1.%2.%3.%4.%5.%6.%7.%8", "Deep8"),
    );
    template.styles.push(listStyle("Deep7", 18, 6), listStyle("Deep8", 18, 7));
    const { roles } = inferTemplateProfile(template);
    expect(roles.clause1?.numbering).toMatchObject({ ilvl: 1 });
    expect(roles.clause2?.numbering).toMatchObject({ ilvl: 2 });
    expect(roles.clause3).toBeNull();
    // Without the middle depth the chain ends at the first clause level.
    outline?.levels.splice(2, 1);
    const shallow = inferTemplateProfile({
      ...template,
      styles: template.styles.filter(({ styleId }) => styleId !== "Clause2"),
    });
    expect(shallow.roles.clause1?.numbering).toMatchObject({ ilvl: 1 });
    expect(shallow.roles.clause2).toBeNull();
    expect(shallow.roles.clause3).toBeNull();
  });

  test("the first clause depth stands directly under the heading", () => {
    const template = contractTemplate();
    const outline = template.numbering.abstractNums.at(-1);
    if (outline !== undefined) {
      // A lettered level between the heading and the counted level.
      outline.levels = [
        listLevel(0, "decimal", "Art. %1", "Article"),
        listLevel(1, "lowerLetter", "%2)", "Letter"),
        listLevel(2, "decimal", "%1.%3.", "Clause1"),
      ];
    }
    const dropped = new Set(["Clause2", "Roman"]);
    const { roles } = inferTemplateProfile({
      ...template,
      styles: template.styles
        .filter(({ styleId }) => !dropped.has(styleId))
        .map((style) => {
          if (style.styleId === "Letter") {
            return { ...style, numPr: { numId: 18, ilvl: 1 } };
          }
          return style.styleId === "Clause1"
            ? { ...style, numPr: { numId: 18, ilvl: 2 } }
            : style;
        }),
      blocks: template.blocks.filter(
        ({ styleId }) => styleId === null || !dropped.has(styleId),
      ),
    });
    expect(roles.articleHeading).toMatchObject({ styleId: "Article" });
    expect(roles.letter).toMatchObject({ styleId: "Letter" });
    expect(roles.clause1).toBeNull();
  });

  test("two styles on one level of the outline do not shift the clause depths", () => {
    const template = contractTemplate();
    template.styles.push({
      styleId: "Clause1Tight",
      name: "Clause 1.1 tight",
      type: "paragraph",
      basedOn: "Normal",
      numPr: { numId: 18, ilvl: 1 },
      outlineLvl: null,
      alignment: null,
      isDefault: false,
    });
    const { roles } = inferTemplateProfile(template);
    expect(roles.clause1).toMatchObject({ styleId: "Clause1" });
    expect(roles.clause2?.numbering).toMatchObject({ ilvl: 2 });
    expect(roles.clause3).toBeNull();
  });

  test("reports text that a 3-D scene showing nothing turns into a picture", () => {
    const template = contractTemplate();
    const level = (abstractNumId: number, ilvl: number) =>
      ({ kind: "level", abstractNumId, ilvl }) as const;
    const { health } = inferTemplateProfile({
      ...template,
      invisibleEffects: [
        { part: "word/numbering.xml", effect: "glow", owner: level(2, 0) },
        { part: "word/numbering.xml", effect: "scene3d", owner: level(2, 0) },
        { part: "word/numbering.xml", effect: "props3d", owner: level(2, 0) },
        { part: "word/numbering.xml", effect: "scene3d", owner: level(2, 3) },
        {
          part: "word/styles.xml",
          effect: "scene3d",
          owner: { kind: "style", styleId: "Title" },
        },
        {
          part: "word/styles.xml",
          effect: "shadow",
          owner: { kind: "style", styleId: "Body" },
        },
        {
          part: "word/styles.xml",
          effect: "scene3d",
          owner: { kind: "defaults" },
        },
        {
          part: "word/header1.xml",
          effect: "scene3d",
          owner: { kind: "text" },
        },
      ],
    });

    expect(health).toEqual([
      { kind: "numberDrawnAsPicture", abstractNumId: 2, ilvl: 0 },
      { kind: "numberDrawnAsPicture", abstractNumId: 2, ilvl: 3 },
      { kind: "textDrawnAsPicture", styleId: "Title" },
      { kind: "textDrawnAsPicture", styleId: null },
    ]);
    expect(inferTemplateProfile(template).health).toEqual([]);
  });

  test("finds a numbered level whose style sets it apart from its siblings", () => {
    const template = contractTemplate();
    const withLooks = (
      looks: Record<string, { bold: boolean; size: number | null }>,
    ) => ({
      ...template,
      styles: template.styles.map((style) => ({
        ...style,
        bold: false,
        size: 22,
        keepNext: false,
        ...looks[style.styleId],
      })),
    });
    // The second clause level in bold and a size up, under plain siblings.
    const apart = inferTemplateProfile(
      withLooks({
        Article: { bold: true, size: 22 },
        Clause2: { bold: true, size: 24 },
      }),
    );
    expect(apart.health).toEqual([
      {
        kind: "levelSetApart",
        role: "clause2",
        styleId: "Clause2",
        bold: true,
        size: 24,
        insteadStyleId: "Clause1",
      },
    ]);
    // The template's own target stays in the profile.
    expect(apart.roles.clause2?.styleId).toBe("Clause2");
    expect(parseTemplateProfile(apart).isOk()).toBe(true);

    // An item level takes an item's style.
    expect(
      inferTemplateProfile(withLooks({ Roman: { bold: false, size: 18 } }))
        .health,
    ).toMatchObject([{ role: "roman", insteadStyleId: "Letter" }]);
    // Levels that all look alike, a template that sets every level in
    // bold, and an inspection without the looks: nothing is found.
    expect(inferTemplateProfile(withLooks({})).health).toEqual([]);
    expect(
      inferTemplateProfile(
        withLooks({
          Clause1: { bold: true, size: 22 },
          Clause2: { bold: true, size: 22 },
          Letter: { bold: true, size: 22 },
          Roman: { bold: true, size: 22 },
          Body: { bold: true, size: 22 },
        }),
      ).health,
    ).toEqual([]);
    expect(inferTemplateProfile(template).health).toEqual([]);
    // Two looks with as many styles each (two plain clause styles, two
    // bold item styles, the body in a third size): no look is the
    // template's own, and nothing is found.
    expect(
      inferTemplateProfile(
        withLooks({
          Letter: { bold: true, size: 22 },
          Roman: { bold: true, size: 22 },
          Body: { bold: false, size: 20 },
        }),
      ).health,
    ).toEqual([]);
  });

  test("a finding that names a style the template lacks is refused", () => {
    const template = contractTemplate();
    const inferred = inferTemplateProfile(template);
    expect(
      validateTemplateProfile(
        {
          ...inferred,
          health: [
            {
              kind: "levelSetApart",
              role: "clause2",
              styleId: "Clause2",
              bold: true,
              size: 24,
              insteadStyleId: "Missing",
            },
          ],
        },
        template,
      ),
    ).toContainEqual({
      severity: "error",
      code: "unknownStyle",
      role: "clause2",
    });
  });

  test("reads the style the template writes its tables in, by its name and its samples", () => {
    const template = contractTemplate();
    expect(inferTemplateProfile(template).tableText).toBeUndefined();
    const cell = template.blocks.find(({ id }) => id === "p15");
    const body = template.styles.find(({ isDefault }) => isDefault);
    if (cell === undefined || body === undefined) {
      throw new Error("fixture");
    }
    const tableText = {
      ...body,
      styleId: "TableText",
      name: "Text in a table",
      isDefault: false,
    };
    const inCells = {
      ...template,
      styles: [...template.styles, tableText],
      blocks: template.blocks.map((block) =>
        block.id === "p15"
          ? { ...block, styleId: "TableText", styleName: "Text in a table" }
          : block,
      ),
    };
    expect(inferTemplateProfile(inCells).tableText).toEqual({
      styleId: "TableText",
    });
    // A style of that name the sample also writes outside a table is not it.
    const outside = {
      ...inCells,
      blocks: inCells.blocks.map((block) =>
        block.id === "p16"
          ? { ...block, styleId: "TableText", styleName: "Text in a table" }
          : block,
      ),
    };
    expect(inferTemplateProfile(outside).tableText).toBeUndefined();
    expect(
      validateTemplateProfile(
        { ...inferTemplateProfile(template), tableText: { styleId: "Gone" } },
        template,
      ).map(({ code }) => code),
    ).toContain("unknownStyle");
  });

  test("a list whose styles are named for annexes is not the outline, however many samples it has", () => {
    const template = contractTemplate();
    const own = inferTemplateProfile(template).roles;
    const sample = template.blocks.find(
      ({ styleId }) => styleId === own.clause1?.styleId,
    );
    // As many styled levels as the outline has.
    const levels = template.numbering.abstractNums
      .find(
        ({ abstractNumId }) =>
          abstractNumId === own.articleHeading?.numbering?.abstractNumId,
      )
      ?.levels.filter(({ pStyle }) => pStyle !== null);
    if (sample === undefined || levels === undefined) {
      throw new Error("the fixture has a clause sample and an outline");
    }
    const annexStyle = (styleId: string, name: string, ilvl: number) => ({
      styleId,
      name,
      type: "paragraph" as const,
      basedOn: null,
      numPr: { numId: 40, ilvl },
      outlineLvl: null,
      alignment: null,
      isDefault: false,
    });
    // A report: a short body and long annexes in a list of their own with
    // as many levels.
    const report = {
      ...template,
      styles: [
        ...template.styles,
        ...levels.map(({ ilvl }) =>
          annexStyle(
            `AnnexL${String(ilvl)}`,
            `Clause annex ${String(ilvl)}`,
            ilvl,
          ),
        ),
      ],
      numbering: {
        abstractNums: [
          ...template.numbering.abstractNums,
          {
            abstractNumId: 12,
            levels: levels.map((level) => ({
              ...level,
              pStyle: `AnnexL${String(level.ilvl)}`,
            })),
          },
        ],
        nums: [...template.numbering.nums, { numId: 40, abstractNumId: 12 }],
      },
      blocks: [
        ...template.blocks,
        ...Array.from({ length: 40 }, (_, position) => ({
          ...sample,
          id: `x${String(position)}`,
          index: template.blocks.length + position,
          styleId: "AnnexL1",
          styleName: "Clause annex 1",
          label: `1.${String(position + 1)}`,
          numbering: { numId: 40, ilvl: 1, abstractNumId: 12 },
        })),
      ],
    };
    const { roles } = inferTemplateProfile(report);
    expect(roles.articleHeading?.styleId).toBe(own.articleHeading?.styleId);
    expect(roles.clause1?.styleId).toBe(own.clause1?.styleId);
  });

  test("lists the deeper levels of another list of the template for marks", () => {
    const template = contractTemplate();
    const withList = {
      ...template,
      numbering: {
        abstractNums: [
          ...template.numbering.abstractNums,
          {
            abstractNumId: 9,
            levels: [0, 1, 2].map((ilvl) => ({
              ilvl,
              numFmt: "decimal",
              lvlText: `%${String(ilvl + 1)}.`,
              start: 1,
              suff: "tab" as const,
              pStyle: null,
              indent: { left: 360 * (ilvl + 1), hanging: 360, firstLine: null },
            })),
          },
        ],
        nums: [...template.numbering.nums, { numId: 30, abstractNumId: 9 }],
      },
    };
    const listed = inferTemplateProfile(withList);
    expect(
      listed.markLevels?.map(({ numId, ilvl, abstractNumId }) => [
        numId,
        ilvl,
        abstractNumId,
      ]),
    ).toEqual([
      [30, 1, 9],
      [30, 2, 9],
    ]);
    expect(validateTemplateProfile(listed, withList)).toEqual([]);
    expect(parseTemplateProfile(listed).isOk()).toBe(true);
    expect(inferTemplateProfile(template).markLevels).toEqual([]);

    // A level a paragraph of the template is numbered by, or a style is
    // bound to, is taken: giving it a mark would change what those print.
    const first = withList.blocks.at(0);
    const used = {
      ...withList,
      blocks:
        first === undefined
          ? withList.blocks
          : [
              { ...first, numbering: { numId: 30, ilvl: 1, abstractNumId: 9 } },
              ...withList.blocks.slice(1),
            ],
      styles: [
        ...withList.styles,
        {
          styleId: "ListedTwo",
          name: "Listed Two",
          type: "paragraph" as const,
          basedOn: null,
          numPr: { numId: 30, ilvl: 2 },
          outlineLvl: null,
          alignment: null,
          isDefault: false,
        },
      ],
    };
    expect(inferTemplateProfile(used).markLevels).toEqual([]);
  });

  test("a template with very many such findings still gives a profile that reads back", () => {
    const crowded = inferTemplateProfile({
      ...contractTemplate(),
      invisibleEffects: Array.from({ length: 2500 }, (_, index) => ({
        part: "word/numbering.xml",
        effect: "scene3d" as const,
        owner: {
          kind: "level" as const,
          abstractNumId: Math.floor(index / 9),
          ilvl: index % 9,
        },
      })),
    });

    expect(crowded.health).toHaveLength(2000);
    expect(parseTemplateProfile(crowded).isOk()).toBe(true);
  });
});
