/**
 * CJEU parser tests.
 *
 * The parser reads the class-annotated XHTML Cellar serves, but Cellar
 * also publishes the same decision as Formex XML, which states the
 * structure outright: `GR.SEQ LEVEL` for heading depth, `NP.ECR/NO.P`
 * for paragraph numbers, `INDEX/KEYWORD` for the keyword chain. That
 * makes the publisher, rather than a hand-written expectation, the
 * authority on whether the parser read a document correctly — which is
 * what a language-independent parser needs, since nobody reviewing this
 * repo reads all 24 official languages.
 *
 * Fixtures are recorded by `scripts/record-eu-ecj-fixtures.ts` and
 * gzipped; see that script for why each document is in the corpus.
 *
 * Each fixture is asserted in one test so its XHTML, AST and Formex
 * tree are collectable as soon as that document is done. These are the
 * largest documents in the repo's fixtures and a per-assertion split
 * held all of them at once, against the suite's peak-RSS budget.
 */

import { Glob } from "bun";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { fileURLToPath } from "node:url";

import {
  ecjDocumentHtml,
  ecjDocumentRoot,
  ecjPageCarriesChrome,
  parseEcjDecisionHtml as uncheckedParseEcjDecisionHtml,
} from "@stll/case-law-parsers/eu-ecj";
import {
  normalizeOracleText,
  parseFormex,
} from "@stll/case-law-parsers/eu-ecj-formex";
import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";
import { load } from "@stll/html";
import { headingPathsByAnchor } from "@stll/legal-ast";
import {
  hasBlockInlines,
  hasInlineChildren,
} from "@stll/legal-ast/document-ast";
import type { Block, Inline } from "@stll/legal-ast/document-ast";
import { sectionsFromAst } from "@stll/legal-ast/sections-from-ast";

import {
  manifestationStem,
  PORTAL_CORPUS,
  PORTAL_DOCUMENT_CONTAINER,
  PORTAL_STEM_SUFFIX,
  type PortalPair,
  portalStem,
  SHELL_STEM,
  SHELL_STEM_SUFFIX,
} from "./__fixtures__/eu-ecj/corpus";

const parseEcjDecisionHtml = guardParser(uncheckedParseEcjDecisionHtml);

/**
 * Every test here gunzips and parses one of the largest fixtures in the repo,
 * twice — once as XHTML and once as Formex — which runs for seconds, close
 * enough to the 5s default that these fail on a loaded machine rather than on
 * a defect. Stated once for the file because the cost is the file's, not one
 * test's; a real hang still ends the run well inside the runner's own
 * deadline.
 */
setDefaultTimeout(30_000);

const FIXTURES_DIR = new URL("__fixtures__/eu-ecj/", import.meta.url);

const decoder = new TextDecoder();

const readFixture = async (name: string): Promise<string | undefined> => {
  const file = Bun.file(new URL(name, FIXTURES_DIR));
  if (!(await file.exists())) {
    return undefined;
  }
  return decoder.decode(Bun.gunzipSync(await file.bytes()));
};

const fixtureStems = await Array.fromAsync(
  new Glob("*.html.gz").scan(fileURLToPath(FIXTURES_DIR)),
).then((names) =>
  names.map((name) => name.replace(/\.html\.gz$/u, "")).toSorted(),
);

if (fixtureStems.length === 0) {
  throw new Error(
    "No eu-ecj parser fixtures found; run scripts/record-eu-ecj-fixtures.ts",
  );
}

/**
 * Recordings that hold a decision. A shell recording holds none, so
 * every completeness and fidelity assertion below would be false of it.
 */
const decisionStems = fixtureStems.filter(
  (stem) => !stem.endsWith(SHELL_STEM_SUFFIX),
);

/** Replace every link inline with the text it carries. */
const flattenLinks = (inlines: readonly Inline[]): Inline[] =>
  inlines.flatMap((node): Inline[] => {
    if (node.type === "link") {
      return flattenLinks(node.children);
    }
    if (!hasInlineChildren(node)) {
      return [node];
    }
    return [{ ...node, children: flattenLinks(node.children) }];
  });

/**
 * Join runs of text inlines into one, so that text arrived at by
 * flattening a link compares equal to text the walk never split.
 */
const mergeAdjacentText = (inlines: readonly Inline[]): Inline[] => {
  const merged: Inline[] = [];
  for (const node of inlines) {
    const previous = merged.at(-1);
    if (
      node.type === "text" &&
      previous?.type === "text" &&
      previous.anonymized === node.anonymized
    ) {
      merged[merged.length - 1] = {
        ...previous,
        text: previous.text + node.text,
      };
      continue;
    }
    merged.push(
      hasInlineChildren(node)
        ? { ...node, children: mergeAdjacentText(node.children) }
        : node,
    );
  }
  return merged;
};

/**
 * Blocks with cross-reference targets dropped, their text kept.
 *
 * The publisher addresses the same cross-references differently in its
 * two encodings: a manifestation links them by absolute Cellar ECLI
 * URL, a portal page by a path relative to itself, which means nothing
 * once the decision is stored and so is flattened to text. That is the
 * publisher's difference, and it is the only one a comparison between
 * the two encodings may tolerate.
 */
const withoutLinkTargets = (blocks: readonly Block[]): Block[] =>
  blocks.map((block) =>
    hasBlockInlines(block)
      ? { ...block, inlines: mergeAdjacentText(flattenLinks(block.inlines)) }
      : block,
  );

const countLinks = (inlines: readonly Inline[]): number => {
  let total = 0;
  for (const node of inlines) {
    if (node.type === "text" || node.type === "line-break") {
      continue;
    }
    if (node.type === "link") {
      total += 1;
    }
    if (hasInlineChildren(node)) {
      total += countLinks(node.children);
    }
  }
  return total;
};

const countBlockLinks = (blocks: readonly Block[]): number => {
  let total = 0;
  for (const block of blocks) {
    if (hasBlockInlines(block)) {
      total += countLinks(block.inlines);
    }
  }
  return total;
};

describe("parseEcjDecisionHtml", () => {
  test.each(decisionStems)("%s", async (stem) => {
    const [celex = "", language = ""] = stem.split(".");
    const html = await readFixture(`${stem}.html.gz`);
    if (html === undefined) {
      throw new Error(`Missing fixture for ${stem}`);
    }

    const parsed = parseEcjDecisionHtml({
      caseNumber: celex,
      ecli: undefined,
      court: "Court of Justice",
      decisionDate: undefined,
      decisionType: undefined,
      sourceUrl: undefined,
      celex,
      html,
    });
    const blocks = parsed.documentAst.blocks;

    // ── Completeness ─────────────────────────────────────────
    // Text that never reaches the AST is invisible in the reader and
    // to the AI pipeline, and nothing downstream can tell it is gone.
    // These assertions come first because they are the ones that must
    // never be relaxed to make a parser change land.

    // The pre-parser state of this adapter was an empty AST for every
    // ECJ decision, in every language. That must now be a failure, not
    // the accepted default.
    expect(blocks.length).toBeGreaterThan(0);
    expect(parsed.fulltext.length).toBeGreaterThan(1000);
    // Every recording of a real decision is bounded by the converter's own
    // markers, in every layout the corpus holds — the prefixed vocabulary,
    // the unprefixed one, and the oldest layout's bare wrapper. The adapter
    // reads the fallback boundary as "this response is not a decision", so
    // this is what says no published document can take that path.
    expect(parsed.boundary).toBe("converter");
    // CONTENT_LOSS and MISSING_WORDS from the shared validator are the
    // real completeness guard: they compare the AST's words against the
    // source document's, so text dropped anywhere shows up here.
    expect(parsed.validationIssues).toEqual([]);

    // ── Fidelity ─────────────────────────────────────────────
    // Structure the parser recovered on top of that text. Wrong shape
    // is a bad reading experience, not a wrong answer, so this is the
    // part allowed a known tail on documents outside the corpus.

    // Paragraph numbers are structure, not text: 1..n, no gaps, and
    // anchored on the publisher's own `pointN` ids so deep links match
    // the fragments EUR-Lex and the Court's cross-references use.
    const numbered = blocks.flatMap((block) =>
      block.type === "paragraph" && block.number !== undefined
        ? [{ number: block.number, anchorId: block.anchorId }]
        : [],
    );
    expect(numbered.map((block) => block.number)).toEqual(
      Array.from({ length: numbered.length }, (_, i) => i + 1),
    );
    expect(numbered.map((block) => block.anchorId)).toEqual(
      numbered.map((block) => `point${block.number}`),
    );
    expect(new Set(blocks.map((block) => block.anchorId)).size).toBe(
      blocks.length,
    );

    // Sections give the reader's structure margin something to show.
    const sections = sectionsFromAst(blocks);
    expect(sections.length).toBeGreaterThan(1);
    expect(sections.map((section) => section.index)).toEqual(
      sections.map((_, index) => index),
    );
    // Sections are cut at the document's own level-1 headings, and at
    // the operative part, which courts introduce with a sentence
    // rather than a heading. So a section is titled unless it is one
    // of those unheaded runs.
    expect(
      sections.filter((section) => section.title !== null).length,
    ).toBeGreaterThan(1);

    // The ruling is a section of its own. No heading that covers the
    // reasoning ("Costs", "Balancing of interests") may also cover the
    // operative part, or every outline files the ruling under it.
    const paths = headingPathsByAnchor(blocks);
    const headingsOf = (role: "holding" | "reasoning") =>
      new Set(
        blocks
          .filter((block) =>
            role === "holding"
              ? block.type === "paragraph" && block.role === "holding"
              : block.type === "paragraph" && block.number !== undefined,
          )
          .flatMap((block) =>
            (paths.get(block.anchorId) ?? []).map(({ anchorId }) => anchorId),
          ),
      );
    const reasoningHeadings = headingsOf("reasoning");
    expect(
      [...headingsOf("holding")].filter((anchor) =>
        reasoningHeadings.has(anchor),
      ),
    ).toEqual([]);

    const formex = await readFixture(`${stem}.fmx.xml.gz`);
    if (formex === undefined) {
      return;
    }

    // Everything above is completeness and applies to every layout.
    // What follows compares structure against Formex, and only the
    // layouts that publish structure can be held to it: the oldest one
    // prints paragraph numbers as ordinary text, names its sections
    // with `<h2>` where Formex declares more, and omits the keyword
    // chain from the rendering entirely. The parser reads its numbers off
    // the text, but the Formex of those works encodes the printed Reports,
    // whose numbering also runs through the report for the hearing, so it
    // is no oracle for them; their tests are below. Its `pointN` anchors
    // are the marker for the layouts Formex can check.
    if (!html.includes('id="point')) {
      expect(parsed.keywords).toEqual([]);
      return;
    }

    const oracle = parseFormex(formex);

    expect(parsed.keywords).toEqual(oracle.keywords);
    expect(numbered.map((block) => block.number)).toEqual(
      oracle.paragraphNumbers,
    );

    // Formex declares the document's own section tree. Every entry must
    // appear as a heading, in order and at the same depth. The parser
    // may hold headings Formex models elsewhere (an opinion's "Table of
    // contents" line), so this is containment, not equality.
    const headings = blocks.flatMap((block) =>
      block.type === "heading" && block.role === "section-heading"
        ? [{ level: block.level, text: normalizeOracleText(block.plainText) }]
        : [],
    );
    let cursor = 0;
    for (const expected of oracle.headings) {
      const at = headings.findIndex(
        // oxlint-disable-next-line no-loop-func -- `cursor` is the walk's position; the closure reads it on the same iteration it is set
        (heading, index) => index >= cursor && heading.text === expected.text,
      );
      expect({ language, heading: expected.text, found: at !== -1 }).toEqual({
        language,
        heading: expected.text,
        found: true,
      });
      expect(headings[at]).toEqual(expected);
      cursor = at + 1;
    }

    const holdings = blocks
      .filter((block) => block.type === "paragraph" && block.role === "holding")
      .map((block) => normalizeOracleText(block.plainText));
    for (const item of oracle.operativeItems) {
      expect(holdings.some((holding) => holding.includes(item))).toBe(true);
    }

    expect(
      blocks.some(
        (block) => block.type === "paragraph" && block.role === "signature",
      ),
    ).toBe(oracle.hasSignature);
  });

  test("keeps every document kind in the corpus", async () => {
    const kinds = new Set<string>();
    for (const stem of decisionStems) {
      const formex = await readFixture(`${stem}.fmx.xml.gz`);
      if (formex !== undefined) {
        kinds.add(parseFormex(formex).kind);
      }
    }

    // Dropping a document kind from the corpus would silently narrow
    // every assertion above, so the corpus itself is asserted.
    expect([...kinds].toSorted()).toEqual(["CONCLUSION", "JUDGMENT", "ORDER"]);
  });

  test("keeps both converter spellings in the corpus", async () => {
    const spellings = new Set<string>();
    for (const stem of decisionStems) {
      const html = await readFixture(`${stem}.html.gz`);
      if (html === undefined) {
        continue;
      }
      spellings.add(
        html.includes('class="coj-normal"') ? "coj-prefixed" : "unprefixed",
      );
    }

    // Documents converted before the Publications Office's version 9
    // pipeline spell the class vocabulary without the `coj-` prefix.
    // They are most of the pre-2019 corpus, and they parsed to a
    // structureless wall of text until the parser accepted both.
    expect([...spellings].toSorted()).toEqual(["coj-prefixed", "unprefixed"]);
  });

  /**
   * The publisher serves the same converter output twice: on its own,
   * and embedded in a portal page that adds navigation, inline scripts,
   * a contact block and a footer around it. Those are the site's, not
   * the Court's, so the parse must be the same either way.
   *
   * Driven off `PORTAL_CORPUS`, the same list the recorder writes from,
   * so a declared pair cannot be recorded without being compared.
   */
  test.each(
    PORTAL_CORPUS.map((pair) => [manifestationStem(pair), pair] as const),
  )(
    "reads only the decision out of the page carrying it: %s",
    async (_stem: string, pair: PortalPair) => {
      const decision = await readFixture(`${manifestationStem(pair)}.html.gz`);
      const page = await readFixture(`${portalStem(pair)}.html.gz`);
      if (decision === undefined || page === undefined) {
        throw new Error(
          `Missing the ${manifestationStem(pair)} pair; run scripts/record-eu-ecj-fixtures.ts`,
        );
      }

      // Both halves are the publisher's own output for one decision, and
      // the page is mostly not the decision. Without that the comparison
      // below would hold over nothing.
      expect(page).toContain(PORTAL_DOCUMENT_CONTAINER);
      expect(decision).not.toContain(PORTAL_DOCUMENT_CONTAINER);
      expect(page.length).toBeGreaterThan(decision.length * 1.5);

      const parsePair = (html: string) =>
        parseEcjDecisionHtml({
          caseNumber: pair.celex,
          ecli: undefined,
          court: "Court of Justice",
          decisionDate: undefined,
          decisionType: undefined,
          sourceUrl: undefined,
          language: pair.language.toLowerCase(),
          celex: pair.celex,
          html,
        });

      const parsedDecision = parsePair(decision);
      const parsedPage = parsePair(page);

      // One equality carries both halves of the guarantee: nothing the
      // page adds may reach the AST, and nothing the decision holds may
      // be lost on the way. Stating it this way also keeps the parser
      // honest, since no list of things to ignore can satisfy it — and a
      // list would only ever be right in the language it was written in.
      //
      // Whole blocks rather than their text: type, role, heading level,
      // paragraph number, anchor and inline structure all decide how a
      // decision renders and cites, and every one of them can change
      // while the text stays identical. Block ids and anchors are
      // counter-derived, so two parses of one decision produce the same
      // ones. The right-hand side is oracle-checked against Formex above.
      expect(withoutLinkTargets(parsedPage.documentAst.blocks)).toEqual(
        withoutLinkTargets(parsedDecision.documentAst.blocks),
      );
      // The one tolerated difference has to be doing real work, or the
      // comparison above would be equally true of two link-free ASTs.
      expect(
        countBlockLinks(parsedDecision.documentAst.blocks),
      ).toBeGreaterThan(0);
      expect(parsedPage.fulltext).toEqual(parsedDecision.fulltext);
      expect(parsedPage.keywords).toEqual(parsedDecision.keywords);

      // Completeness is measured against the decision, not the page. An
      // issue here would read as a lost-content parse and send a correct
      // AST down the caller's fallback, which stores the page's text.
      expect(parsedPage.validationIssues).toEqual([]);

      // That fallback takes the same boundary without parsing, so it
      // cannot store the page either.
      const bounded = ecjDocumentHtml(page);
      expect(bounded.boundary).toBe("converter");
      expect(bounded.html).not.toContain(PORTAL_DOCUMENT_CONTAINER);
      expect(parsePair(bounded.html).fulltext).toEqual(parsedDecision.fulltext);

      // A decision served on its own is already the whole document, so
      // bounding must leave it byte-identical — and it is still the
      // converter's markers that say so, not the absence of a page.
      expect(ecjDocumentHtml(decision)).toEqual({
        boundary: "converter",
        html: decision,
      });
    },
  );

  /**
   * The boundary is also the answer to "is this converter output at
   * all". A page the publisher serves where a decision would be carries
   * site chrome and nothing else, and reports the fallback boundary —
   * which is what tells the adapter it is holding a page rather than a
   * layout it failed to recognise.
   */
  test("tells a page served instead of a decision from an unmatched one", async () => {
    const [shell, decision, page] = await Promise.all([
      readFixture(`${SHELL_STEM}.html.gz`),
      readFixture(
        `${manifestationStem({ celex: "62013TO0488", language: "CS" })}.html.gz`,
      ),
      readFixture(
        `${portalStem({ celex: "62022CJ0128", language: "EN" })}.html.gz`,
      ),
    ]);
    if (shell === undefined || decision === undefined || page === undefined) {
      throw new Error(`Missing the ${SHELL_STEM} recording or its decision`);
    }

    // Two of the publisher's own annotations, and the refusal needs both.
    // The shell has the site's component library and no converter output.
    expect(ecjDocumentRoot(load(shell)).boundary).toBe("page-chrome");
    // The same decision, in the language the Court did publish it in:
    // without this the assertion above would hold of a parser that had
    // simply stopped finding markers anywhere.
    expect(ecjDocumentRoot(load(decision)).boundary).toBe("converter");
    expect(ecjPageCarriesChrome(load(decision))).toBe(false);
    // The portal page carries both, and the converter's markers decide:
    // there is a decision inside it, so it is bounded, not refused.
    expect(ecjPageCarriesChrome(load(page))).toBe(true);
    expect(ecjDocumentRoot(load(page)).boundary).toBe("converter");
    // A layout this parser does not recognise is unmatched, not a page.
    // It keeps the whole body, which is what rule 10 requires of it.
    expect(
      ecjDocumentRoot(load("<html><body><p>Rozsudok</p></body></html>"))
        .boundary,
    ).toBe("document");
  });

  test("no recording of a decision carries the publisher's chrome", async () => {
    // The chrome half of the pair, over the whole corpus: a bare
    // manifestation is converter output and nothing else, in every layout,
    // including the pre-v9 spelling that carries no `coj-` class at all.
    for (const stem of decisionStems) {
      const html = await readFixture(`${stem}.html.gz`);
      if (html === undefined || stem.endsWith(PORTAL_STEM_SUFFIX)) {
        continue;
      }
      expect({
        stem,
        chrome: ecjPageCarriesChrome(load(html)),
      }).toEqual({ stem, chrome: false });
    }
  });

  test("holds one declared shell recording", () => {
    // A shell on disk that nothing declares would silently sit out the
    // decision corpus's assertions, which is the opposite of coverage.
    const recorded = fixtureStems
      .filter((stem) => stem.endsWith(SHELL_STEM_SUFFIX))
      .toSorted();

    expect(recorded).toEqual([SHELL_STEM]);
  });

  test("compares every portal recording it holds", () => {
    // The other direction of the check above: a recording on disk that
    // no entry declares is never compared against anything, and would
    // sit there reading as coverage.
    const recorded = fixtureStems
      .filter((stem) => stem.endsWith(PORTAL_STEM_SUFFIX))
      .toSorted();

    expect(recorded).toEqual(PORTAL_CORPUS.map(portalStem).toSorted());
  });

  /**
   * The boundary is the deepest element holding every marker, and a
   * marked element that holds the others is that boundary itself. Taking
   * its container instead — which is what the oldest layout needs, since
   * its one marker is its own wrapper — would step back out into the
   * page around it.
   */
  test("keeps the boundary at a marked element that holds the rest", () => {
    const html = [
      "<html><body><div class='page'>",
      "<p class='site-nav'>Navigation, contact and telephone options</p>",
      "<div class='coj-normal' lang='en'>",
      "<p class='coj-sum-title-1'>ORDER OF THE COURT</p>",
      "<p class='coj-normal'>Body paragraph.</p>",
      "</div>",
      "<p class='site-footer'>Legal notice and cookies</p>",
      "</div></body></html>",
    ].join("");

    const { documentAst } = parseEcjDecisionHtml({
      caseNumber: "C-1/00",
      ecli: undefined,
      court: "Court of Justice",
      decisionDate: undefined,
      decisionType: undefined,
      sourceUrl: undefined,
      celex: "62000CJ0001",
      html,
    });

    expect(documentAst.blocks.map((block) => block.plainText)).toEqual([
      "ORDER OF THE COURT",
      "Body paragraph.",
    ]);
  });

  /**
   * The counterpart of the test above, and the reason the promotion it
   * pins is not simply removed: the oldest layout annotates nothing but
   * its wrapper, so the document is the wrapper's container, and text
   * the publisher put beside the wrapper is still the decision's.
   */
  test("keeps container text when only the wrapper is marked", () => {
    const html = [
      "<html><body><div class='listNotice'>",
      "<p>Case reference line</p>",
      "<div class='texte'><p>Body paragraph.</p></div>",
      "</div></body></html>",
    ].join("");

    const { documentAst } = parseEcjDecisionHtml({
      caseNumber: "C-1/00",
      ecli: undefined,
      court: "Court of Justice",
      decisionDate: undefined,
      decisionType: undefined,
      sourceUrl: undefined,
      celex: "62000CJ0001",
      html,
    });

    expect(documentAst.blocks.map((block) => block.plainText)).toEqual([
      "Case reference line",
      "Body paragraph.",
    ]);
  });

  test("keeps loose text around paragraphs, nested wrappers and tables in source order", () => {
    const html = [
      "<html><body><div class='listNotice'>",
      "Before paragraph.",
      "<p>Paragraph text.</p>",
      "Between wrappers.",
      "<div>Inside wrapper.</div>",
      "Before table.",
      "<table><tr><td>Table text.</td></tr></table>",
      "After table.",
      "</div></body></html>",
    ].join("");

    const { documentAst } = parseEcjDecisionHtml({
      caseNumber: "C-1/00",
      ecli: undefined,
      court: "Court of Justice",
      decisionDate: undefined,
      decisionType: undefined,
      sourceUrl: undefined,
      celex: "62000CJ0001",
      html,
    });

    expect(documentAst.blocks.map((block) => block.plainText)).toEqual([
      "Before paragraph.",
      "Paragraph text.",
      "Between wrappers.",
      "Inside wrapper.",
      "Before table.",
      "Table text.",
      "After table.",
    ]);
  });

  /**
   * Rule 10 as an invariant rather than an example: a row the
   * marker/content rules do not match is still walked for its text.
   * The converter emits a numbered paragraph as a two-cell row, so the
   * shape rules read cell 1 as the marker and cell 2 as its content —
   * but a decision quoting a tariff or rate table carries a column per
   * heading, description and rate, and a header row of `th`.
   *
   * Both dimensions the publisher varies are asserted together: how many
   * cells a row holds, and which section it sits in. A row the source
   * put in `<thead>` or `<tfoot>` never reaches the cell rules at all,
   * so a check that fixes the section to `<tbody>` cannot see it go
   * missing. Losing either way is invisible downstream — the AST reads
   * as complete.
   */
  test("keeps every cell of every row shape, in every row section", () => {
    const sections = ["thead", "tbody", "tfoot"] as const;
    const cellText = (section: string, row: number, cell: number) =>
      `${section}-r${row}c${cell} content`;
    const shapes = [1, 2, 3, 4, 5];
    const body = sections
      .map((section) => {
        const rows = shapes
          .map((cellCount, row) => {
            const tag = row % 2 === 0 ? "td" : "th";
            const cells = Array.from(
              { length: cellCount },
              (_, cell) =>
                `<${tag}><p>${cellText(section, row, cell)}</p></${tag}>`,
            ).join("");
            return `<tr>${cells}</tr>`;
          })
          .join("");
        return `<${section}>${rows}</${section}>`;
      })
      .join("");
    const html = [
      "<html><body><div class='coj-normal' lang='en'>",
      "<p class='coj-sum-title-1'>JUDGMENT OF THE COURT</p>",
      `<table>${body}</table>`,
      "</div></body></html>",
    ].join("");

    const { fulltext } = parseEcjDecisionHtml({
      caseNumber: "C-1/00",
      ecli: undefined,
      court: "Court of Justice",
      decisionDate: undefined,
      decisionType: undefined,
      sourceUrl: undefined,
      celex: "62000CJ0001",
      html,
    });

    const missing = sections.flatMap((section) =>
      shapes.flatMap((cellCount, row) =>
        Array.from({ length: cellCount }, (_, cell) =>
          cellText(section, row, cell),
        ).filter((text) => !fulltext.includes(text)),
      ),
    );
    expect(missing).toEqual([]);
  });

  test("keeps a cell's own text however it is arranged around its elements", () => {
    // Cellar writes a quoted entry as loose text around the spans that
    // emphasize part of it, so a cell's text and its elements interleave
    // in every order. The text is the cell's content just as much as the
    // elements are, and no arrangement may drop it.
    const loose = (position: string) => `loose-${position} content`;
    const arrangements = {
      "text only": loose("only"),
      "text then span": `${loose("before")} <span class="coj-italic">emph</span>`,
      "span then text": `<span class="coj-italic">emph</span> ${loose("after")}`,
      "text around a span": `${loose("before")} <span class="coj-italic">emph</span> ${loose("after")}`,
      "text around a paragraph": `${loose("before")} <p class="coj-normal">block</p> ${loose("after")}`,
      "text around a nested table": `${loose("before")} <table><tr><td><p>nested</p></td></tr></table> ${loose("after")}`,
      "text around an unknown element": `${loose("before")} <section>other</section> ${loose("after")}`,
      "text across a break": `${loose("above")}<br>${loose("below")}`,
      "spans across a break": `<span class="coj-italic">${loose("above")}</span><br><span class="coj-italic">${loose("below")}</span>`,
      "text across an indented break": `${loose("above")} <br> ${loose("below")}`,
      "text before trailing breaks": `${loose("edge")} <br> <br> `,
      "text after leading breaks": ` <br> <br> ${loose("edge")}`,
    };

    const rows = Object.values(arrangements)
      .map(
        (cell, index) =>
          `<tr><td><span class="coj-count" id="point${index + 1}">${index + 1}</span></td><td>${cell}</td></tr>`,
      )
      .join("");
    const html = [
      "<html><body><div class='coj-normal' lang='en'>",
      "<p class='coj-sum-title-1'>JUDGMENT OF THE COURT</p>",
      `<table>${rows}</table>`,
      "</div></body></html>",
    ].join("");

    const { documentAst, fulltext, validationIssues } = parseEcjDecisionHtml({
      caseNumber: "C-1/00",
      ecli: undefined,
      court: "Court of Justice",
      decisionDate: undefined,
      decisionType: undefined,
      sourceUrl: undefined,
      celex: "62000CJ0001",
      html,
    });

    const dropped = Object.entries(arrangements).filter(
      ([, cell]) =>
        !(cell.match(/loose-\w+ content/gu) ?? []).every((text) =>
          fulltext.includes(text),
        ),
    );
    expect(dropped.map(([name]) => name)).toEqual([]);
    expect(validationIssues).not.toContain("CONTENT_LOSS");
    expect(validationIssues).not.toContain("MISSING_WORDS");

    // `<br>` is the tag whose meaning is not in its contents, so a
    // walker that reads contents sees nothing in it and the lines on
    // either side weld into one word. Both arrangements keep the break:
    // one paragraph per cell, the two lines still apart inside it.
    const acrossABreak = documentAst.blocks.filter((block) =>
      block.plainText.includes(loose("above")),
    );
    expect(acrossABreak).toHaveLength(3);
    for (const block of acrossABreak) {
      expect(block.plainText).toMatch(
        /loose-above content\s*\n\s*loose-below content/u,
      );
    }

    // A break at an edge separates a line from nothing, and the source's
    // indentation puts a blank text node on each side of it. Both are
    // trivia: the paragraph opens and closes on its own words.
    const atAnEdge = documentAst.blocks.filter((block) =>
      block.plainText.includes(loose("edge")),
    );
    expect(atAnEdge).toHaveLength(2);
    for (const block of atAnEdge) {
      const inlines = hasBlockInlines(block) ? block.inlines : [];
      expect(inlines).toEqual([{ type: "text", text: loose("edge") }]);
      expect(block.plainText).toBe(loose("edge"));
    }
  });

  test("anonymizes a cell's own text like the elements beside it", () => {
    // `anon-block` marks content the publisher anonymized, and the flag
    // covers everything inside the marked element. The cell walk starts
    // below it, so a cell that carries the class has to seed the state
    // itself or its loose text leaves the parser unmarked while the
    // spans beside it are marked — the same text, protected or not by
    // where the publisher happened to open a span.
    const html = [
      "<html><body><div class='coj-normal' lang='en'>",
      "<p class='coj-sum-title-1'>JUDGMENT OF THE COURT</p>",
      "<table><tr>",
      `<td><span class="coj-count" id="point1">1</span></td>`,
      `<td class="anon-block">applicant name <span class="coj-italic">and the mark</span> in the case</td>`,
      "</tr></table>",
      "</div></body></html>",
    ].join("");

    const { documentAst } = parseEcjDecisionHtml({
      caseNumber: "C-1/00",
      ecli: undefined,
      court: "Court of Justice",
      decisionDate: undefined,
      decisionType: undefined,
      sourceUrl: undefined,
      celex: "62000CJ0001",
      html,
    });

    const block = documentAst.blocks.find((candidate) =>
      candidate.plainText.includes("applicant name"),
    );
    expect(block?.plainText).toBe("applicant name and the mark in the case");

    const texts: Extract<Inline, { type: "text" }>[] = [];
    const collectText = (inlines: readonly Inline[]): void => {
      for (const inline of inlines) {
        if (inline.type === "text") {
          texts.push(inline);
          continue;
        }
        if (hasInlineChildren(inline)) {
          collectText(inline.children);
        }
      }
    };
    collectText(
      block !== undefined && hasBlockInlines(block) ? block.inlines : [],
    );

    // The loose text is its own inline, so a flag carried only by the
    // element beside it would leave the cell's own words unmarked.
    expect(texts.length).toBeGreaterThan(1);
    expect(texts.map((inline) => inline.text).join("")).toBe(
      "applicant name and the mark in the case",
    );
    expect(texts.filter((inline) => inline.anonymized !== true)).toEqual([]);
  });

  test("reads the keyword chain in a non-Latin script", async () => {
    const html = await readFixture("62022CJ0128.el.html.gz");
    if (html === undefined) {
      throw new Error("Missing Greek fixture");
    }
    const { keywords } = parseEcjDecisionHtml({
      caseNumber: "C-128/22",
      ecli: undefined,
      court: "Court of Justice",
      decisionDate: undefined,
      decisionType: undefined,
      sourceUrl: undefined,
      celex: "62022CJ0128",
      html,
    });

    expect(keywords.length).toBeGreaterThan(10);
    // Guillemets open and close the Greek chain; they are delimiters,
    // not part of the first and last keyword.
    expect(keywords.at(0)?.startsWith("«")).toBe(false);
    expect(keywords.at(-1)?.endsWith("»")).toBe(false);
  });
});

describe("table caption retention", () => {
  const parseCaption = (table: string) =>
    parseEcjDecisionHtml({
      caseNumber: "C-1/00",
      ecli: undefined,
      court: "Court of Justice",
      decisionDate: undefined,
      decisionType: undefined,
      sourceUrl: undefined,
      celex: "62000CJ0001",
      html: `<html><body><div class="coj-normal"><p>Before.</p>${table}<p>After.</p></div></body></html>`,
    });

  test("keeps caption text once before its row in source order", () => {
    const { documentAst } = parseCaption(
      `<table><caption><b>Source caption</b> tail.</caption><tr><td>Row value.</td></tr></table>`,
    );
    expect(documentAst.blocks.map((block) => block.plainText)).toEqual([
      "Before.",
      "Source caption tail.",
      "Row value.",
      "After.",
    ]);
  });

  test("keeps a caption even when its table has no rows", () => {
    const { documentAst } = parseCaption(
      `<table><caption>Caption without rows.</caption></table>`,
    );
    expect(documentAst.blocks.map((block) => block.plainText)).toEqual([
      "Before.",
      "Caption without rows.",
      "After.",
    ]);
  });
});

test("excludes script and style from the keyword metadata chain", () => {
  const { keywords } = parseEcjDecisionHtml({
    caseNumber: "C-1/00",
    ecli: undefined,
    court: "Court of Justice",
    decisionDate: undefined,
    decisionType: undefined,
    sourceUrl: undefined,
    celex: "62000CJ0001",
    html: "<body><p class='coj-sum-title-1'>JUDGMENT</p><p class='coj-index'>First<script>bad-keyword</script> — Second<style>bad-style</style></p><p class='coj-normal'>Decision body.</p></body>",
  });
  expect(keywords).toEqual(["First", "Second"]);
});

test("a range's closing number stays in its keyword, with either separator spacing", () => {
  const keywordsOf = (chain: string) =>
    parseEcjDecisionHtml({
      caseNumber: "C-383/07",
      ecli: undefined,
      court: "Court of Justice",
      decisionDate: undefined,
      decisionType: undefined,
      sourceUrl: undefined,
      celex: "62007CJ0383",
      html: `<body><p class='coj-sum-title-1'>OTSUS</p><p class='coj-index'>${chain}</p><p class='coj-normal'>Body.</p></body>`,
    }).keywords;
  // The chain of C-383/07 in Estonian: paragraphs 1 to 3 of Article 1.
  expect(
    keywordsOf(
      "„Eelotsusetaotlus — Määrus (EÜ) nr 258/97 — Artikli 1 lõiked 1 — 3 — Uuendtoit”",
    ),
  ).toEqual([
    "Eelotsusetaotlus",
    "Määrus (EÜ) nr 258/97",
    "Artikli 1 lõiked 1 — 3",
    "Uuendtoit",
  ]);
  expect(keywordsOf("(Appeal — Article 2(1) — 3 — 2003 reform)")).toEqual([
    "Appeal",
    "Article 2(1) — 3",
    "2003 reform",
  ]);
});

const parseStem = async (stem: string): Promise<Block[]> => {
  const html = await readFixture(`${stem}.html.gz`);
  if (html === undefined) {
    throw new Error(`Missing fixture for ${stem}`);
  }
  const [celex = ""] = stem.split(".");
  return parseEcjDecisionHtml({
    caseNumber: celex,
    ecli: undefined,
    court: "Court of Justice",
    decisionDate: undefined,
    decisionType: undefined,
    sourceUrl: undefined,
    celex,
    html,
  }).documentAst.blocks;
};

const blockWithText = (blocks: readonly Block[], text: string) =>
  blocks.find((block) => block.plainText === text);

test("Cellar's raised spans retain their index boundary", async () => {
  const blocks = await parseStem("62018CC0311.fi");
  expect(
    blocks.some((block) =>
      block.plainText.includes("Tietojen tuojan velvollisuudet (1)"),
    ),
  ).toBe(true);
});

test("the initials of two companies stay apart from the words around them", () => {
  const text = "Tvrdili, že spoločnosti A a B s nimi neboli prepojené.";
  const { documentAst } = parseEcjDecisionHtml({
    caseNumber: "C-1/00",
    ecli: undefined,
    court: "Court of Justice",
    decisionDate: undefined,
    decisionType: undefined,
    sourceUrl: undefined,
    celex: "62000CJ0001",
    html: `<html><body><div class="coj-normal"><p class="coj-normal">${text}</p></div></body></html>`,
  });
  expect(documentAst.blocks.map((block) => block.plainText)).toEqual([text]);
});

test.each(["super", "coj-super"])(
  "Cellar's %s class preserves a provision index",
  (superscriptClass) => {
    const { documentAst } = parseEcjDecisionHtml({
      caseNumber: "C-1/00",
      ecli: undefined,
      court: "Court of Justice",
      decisionDate: undefined,
      decisionType: undefined,
      sourceUrl: undefined,
      celex: "62000CJ0001",
      html: `<html><body><div class="coj-normal"><p class="coj-normal">Article 505<span class="${superscriptClass}">9</span>.</p></div></body></html>`,
    });
    expect(documentAst.blocks.map((block) => block.plainText)).toEqual([
      "Article 505^9.",
    ]);
    expect(documentAst.blocks.at(0)).toMatchObject({
      inlines: [
        { type: "text", text: "Article 505" },
        { type: "superscript", children: [{ type: "text", text: "9" }] },
        { type: "text", text: "." },
      ],
    });
  },
);

const headingTitlesOf = (blocks: readonly Block[], anchorId: string) =>
  (headingPathsByAnchor(blocks).get(anchorId) ?? []).map(({ title }) => title);

/**
 * The oldest layout states its structure only in its text: printed
 * numbers, bare sub-headings, report page markers, a contents line and the
 * publisher's section anchors. Formex is no oracle for these works (see
 * above), so each recording is held to what its pages print.
 */
describe("the oldest layout", () => {
  test.each([
    { stem: "61990CJ0006.en", last: 48, first: "By orders of 9 July" },
    { stem: "61978CJ0120.en", last: 16, first: "BY ORDER OF 28 APRIL" },
    { stem: "62004CJ0144.hu", last: 79, first: "Az előzetes döntéshozatal" },
    { stem: "62013TO0488.cs", last: 41, first: "Dne 6. září 2011" },
  ])(
    "$stem reads the printed numbers 1 to $last as the paragraphs' own",
    async ({ stem, last, first }) => {
      const blocks = await parseStem(stem);
      expect(
        blocks.flatMap((block) =>
          block.type === "paragraph" && block.number !== undefined
            ? [block.number]
            : [],
        ),
      ).toEqual(Array.from({ length: last }, (_, index) => index + 1));
      // The number is structure, not text: it is gone from the paragraph.
      const point1 = blocks.find((block) => block.anchorId === "point1");
      expect(point1?.plainText.startsWith(first)).toBe(true);
    },
  );

  /**
   * The grounds of a decision in the oldest layout, one `<p>` per line, set
   * as the recorded pages set them (`61978CJ0120.en`): the contents line,
   * then each section behind its anchor code.
   */
  const legacyGrounds = (lines: readonly string[]): Block[] =>
    parseEcjDecisionHtml({
      caseNumber: "120/78",
      ecli: undefined,
      court: "Court of Justice",
      decisionDate: undefined,
      decisionType: undefined,
      sourceUrl: undefined,
      celex: "61978CJ0120",
      html: [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<html xmlns="http://www.w3.org/1999/xhtml"><body>',
        '<div class="listNotice"><div class="texte">',
        '<p><a href="#I1">Parties</a><br/><a href="#MO">Grounds</a><br/>',
        '<a href="#DI">Operative part</a><br/></p>',
        '<a name="I1"/><h2 class="rech">Parties</h2><p>IN CASE 120/78</p>',
        '<a name="MO"/><h2 class="rech">Grounds</h2>',
        ...lines.map((line) => `<p>${line}</p>`),
        '<a name="DI"/><h2 class="rech">Operative part</h2>',
        "<p>THE COURT HEREBY RULES:</p>",
        "</div></div></body></html>",
      ].join(""),
    }).documentAst.blocks;

  /** Each paragraph's number, or null, with its text. */
  /** The grounds' paragraphs: everything before the operative part. */
  const numberedLines = (blocks: readonly Block[]) =>
    blocks
      .slice(
        0,
        blocks.findIndex(
          (block) =>
            block.type === "heading" && block.plainText === "Operative part",
        ),
      )
      .flatMap((block) =>
        block.type === "paragraph" && block.role === undefined
          ? [[block.number ?? null, block.plainText] as const]
          : [],
      );

  test("a quoted list item never takes the number of the Court's next paragraph", () => {
    // The quoted item is numbered `2.`, the Court's own `2` follows it: the
    // number expected next is printed twice.
    const blocks = legacyGrounds([
      "1 The national court asks whether either of two readings applies:",
      "2. Second alternative.",
      "2 The Court's next paragraph.",
      "3 It follows that the rule applies.",
      "4 The costs are not recoverable.",
    ]);
    expect(numberedLines(blocks)).toEqual([
      [1, "The national court asks whether either of two readings applies:"],
      [null, "2. Second alternative."],
      [2, "The Court's next paragraph."],
      [3, "It follows that the rule applies."],
      [4, "The costs are not recoverable."],
    ]);
  });

  test("a quoted list running ahead of the Court's numbering stays quoted", () => {
    const blocks = legacyGrounds([
      "1 The provision reads:",
      "2. The Member States shall ensure that the rule applies.",
      "3. They shall inform the Commission.",
      "2 That provision does not apply.",
      "3 It follows that the action is dismissed.",
      "4 The costs are not recoverable.",
    ]);
    expect(numberedLines(blocks).map(([number]) => number)).toEqual([
      1,
      null,
      null,
      2,
      3,
      4,
    ]);
  });

  test("a date opening the grounds is not the first paragraph", () => {
    const blocks = legacyGrounds([
      "1 May 2000 is the date of the contested decision.",
      "1 By application lodged at the Court the applicant seeks annulment.",
      "2 The applicant relies on two pleas.",
    ]);
    expect(numberedLines(blocks)).toEqual([
      [null, "1 May 2000 is the date of the contested decision."],
      [1, "By application lodged at the Court the applicant seeks annulment."],
      [2, "The applicant relies on two pleas."],
    ]);
  });

  test("a number that two paragraphs carry alike numbers neither", () => {
    // Written the same way, a quoted item and the Court's paragraph cannot
    // be told apart; both keep their figure as text, and the run goes on.
    const blocks = legacyGrounds([
      "1. The national court asks:",
      "2. Second alternative.",
      "2. The Court's next paragraph.",
      "3. It follows that the rule applies.",
    ]);
    expect(numberedLines(blocks)).toEqual([
      [1, "The national court asks:"],
      [null, "2. Second alternative."],
      [null, "2. The Court's next paragraph."],
      [3, "It follows that the rule applies."],
    ]);
  });

  test("a quoted question opening with `1 .` keeps its number as text", async () => {
    const blocks = await parseStem("61978CJ0120.en");
    const question = blocks.find((block) =>
      block.plainText.startsWith("1 . MUST THE CONCEPT"),
    );
    expect(question?.type).toBe("paragraph");
    expect(question).not.toHaveProperty("number");
  });

  test("bare sub-headings are headings, nested by their markers", async () => {
    const blocks = await parseStem("61990CJ0006.en");
    const conditions = blockWithText(
      blocks,
      "(b) The conditions for State liability",
    );
    expect(conditions).toMatchObject({ type: "heading", level: 3 });
    expect(headingTitlesOf(blocks, conditions?.anchorId ?? "")).toEqual([
      "Grounds",
      "Liability of the State for loss and damage resulting from breach of its obligations under Community law",
    ]);

    const hungarian = await parseStem("62004CJ0144.hu");
    expect(blockWithText(hungarian, "Jogi háttér")).toMatchObject({
      type: "heading",
    });
    // A quoted list item is punctuated, so it stays a paragraph.
    expect(
      hungarian.find((block) =>
        block.plainText.startsWith("a) az ilyen szerződések"),
      )?.type,
    ).toBe("paragraph");
  });

  test.each(["61990CJ0006.en", "62013TO0488.cs"])(
    "%s opens with its first section, not with the contents line",
    async (stem) => {
      const blocks = await parseStem(stem);
      const sections = blocks.filter(
        (block) => block.type === "heading" && block.level === 1,
      );
      expect(sections.length).toBeGreaterThan(1);
      expect(blocks.at(0)).toBe(sections.at(0));
      // The line repeats every section title, run together.
      expect(
        blocks.some(
          (block) =>
            block.type === "paragraph" &&
            sections.every((section) =>
              block.plainText.includes(section.plainText),
            ),
        ),
      ).toBe(false);
    },
  );

  test("sections take their role from the publisher's anchors", async () => {
    const blocks = await parseStem("61990CJ0006.en");
    const after = (title: string) =>
      blocks.at(blocks.findIndex((block) => block.plainText === title) + 1);
    expect(after("Parties")).toMatchObject({ role: "intro" });
    expect(after("Grounds")).toMatchObject({ number: 1 });
    expect(after("Grounds")).not.toHaveProperty("role");
    // The sentence introducing the ruling is not part of it.
    expect(after("Operative part")).toMatchObject({
      plainText: "On those grounds,",
    });
    expect(after("Operative part")).not.toHaveProperty("role");
    expect(
      blocks.find((block) =>
        block.plainText.startsWith("1. The provisions of Council Directive"),
      ),
    ).toMatchObject({ role: "holding" });
  });

  test("printed report page markers become page anchors", async () => {
    const blocks = await parseStem("61955CJ0008.en");
    const pages = blocks.flatMap((block) =>
      hasBlockInlines(block)
        ? block.inlines.flatMap((inline) =>
            inline.type === "page-anchor" ? [inline.label] : [],
          )
        : [],
    );
    expect(pages).toEqual(["255", "256", "257", "258", "259"]);
    expect(blocks.some((block) => /^P \. \d+$/u.test(block.plainText))).toBe(
      false,
    );
  });
});

describe("converter output", () => {
  test("anchors that repeat are not read as paragraph numbers", async () => {
    // The operative part and the summary each count from `point1`: the ids
    // name lists, and a number that names two passages names neither.
    const html = await readFixture("61955CJ0008.da.html.gz");
    expect(html?.split('id="point1"').length).toBeGreaterThan(2);
    const blocks = await parseStem("61955CJ0008.da");
    expect(
      blocks.filter(
        (block) => block.type === "paragraph" && block.number !== undefined,
      ),
    ).toEqual([]);
    // The marker stays with the text it numbers.
    expect(
      blocks.some((block) =>
        block.plainText.startsWith("1. Sagen antages til realitetsbehandling"),
      ),
    ).toBe(true);
  });

  test("the sentence introducing the ruling heads its own section", async () => {
    const blocks = await parseStem("62019CO0791.en");
    const formula =
      "On those grounds, the Court (Grand Chamber) hereby orders:";
    expect(blockWithText(blocks, formula)).toMatchObject({
      type: "heading",
      level: 1,
    });
    const holdings = blocks.filter(
      (block) => block.type === "paragraph" && block.role === "holding",
    );
    expect(holdings.length).toBeGreaterThan(1);
    for (const holding of holdings) {
      expect(headingTitlesOf(blocks, holding.anchorId)).toEqual([formula]);
    }
  });
});

describe("title lines and the footnote list", () => {
  const parseBody = (body: string) =>
    parseEcjDecisionHtml({
      caseNumber: "C-176/17",
      ecli: undefined,
      court: "Court of Justice",
      decisionDate: undefined,
      decisionType: undefined,
      sourceUrl: undefined,
      celex: "62017CC0176",
      html: `<html><body>${body}</body></html>`,
    }).documentAst.blocks;

  // The markup Cellar serves for an Advocate General's opinion: the title is
  // set over three lines, and the third carries the first note reference.
  const OPINION = [
    "<p class='sum-title-1'><a id='conclusion'></a>OPINION OF ADVOCATE GENERAL</p>",
    "<p class='sum-title-1'>KOKOTT</p>",
    "<p class='sum-title-1'>delivered on 26 April 2018 (<span class='note'><a id='c-E0001' href='#t-E0001'>1</a></span>)</p>",
    "<p class='subtitle'><span class='bold'>Case C‑176/17</span></p>",
    "<p class='normal'>The request concerns consumer protection.</p>",
    "<hr class='note'/>",
    "<p class='note'>(<span class='note'><a id='t-E0001' href='#c-E0001'>1</a></span>)\tOriginal language: German.</p>",
    "<p class='note'>(<span class='note'><a id='t-E0002' href='#c-E0002'>2</a></span>)\tCouncil Directive 93/13/EEC of 5 April 1993.</p>",
    "<p class='note'>Continued text of the second note.</p>",
  ].join("");

  test("a title set over several lines is one decision title", () => {
    const titles = parseBody(OPINION).filter(
      (block) => block.type === "heading" && block.role === "decision-title",
    );
    expect(titles.map((block) => block.plainText)).toEqual([
      "OPINION OF ADVOCATE GENERAL\nKOKOTT\ndelivered on 26 April 2018 (1)",
    ]);
    const [title] = titles;
    expect(
      title?.type === "heading"
        ? title.inlines.filter((inline) => inline.type === "line-break")
        : [],
    ).toHaveLength(2);
  });

  test("a judgment's chamber and date lines are one decision title", () => {
    const titles = parseBody(
      [
        "<p class='coj-sum-title-1'>JUDGMENT OF THE COURT (Fourth Chamber)</p>",
        "<p class='coj-sum-title-1'>16 July 2020</p>",
        "<p class='coj-normal'>Body paragraph.</p>",
      ].join(""),
    ).filter(
      (block) => block.type === "heading" && block.role === "decision-title",
    );
    expect(titles.map((block) => block.plainText)).toEqual([
      "JUDGMENT OF THE COURT (Fourth Chamber)\n16 July 2020",
    ]);
  });

  test("each footnote entry is a note keyed by the anchor its reference names", () => {
    const notes = parseBody(OPINION).flatMap((block) =>
      block.type === "paragraph" && block.note !== undefined
        ? [
            {
              anchorId: block.anchorId,
              note: block.note,
              text: block.plainText,
            },
          ]
        : [],
    );
    expect(notes).toEqual([
      {
        anchorId: "t-E0001",
        note: { type: "footnote", label: "1", noteId: "t-E0001" },
        text: expect.stringContaining("Original language: German."),
      },
      {
        anchorId: "t-E0002",
        note: { type: "footnote", label: "2", noteId: "t-E0002" },
        text: expect.stringContaining("Council Directive 93/13/EEC"),
      },
      {
        anchorId: expect.not.stringMatching(/^t-E0002$/u),
        note: { type: "footnote", label: "2", noteId: "t-E0002" },
        text: "Continued text of the second note.",
      },
    ]);
  });
});

describe("the table of contents after the signatures", () => {
  // The shape EUR-Lex serves for a General Court judgment (T-612/17): the
  // operative part, the signatures, then the converter's own contents table.
  const html = [
    "<html><body>",
    "<p class='coj-sum-title-1'>JUDGMENT OF THE GENERAL COURT (Ninth Chamber, Extended Composition)</p>",
    "<table><tr><td><span class='coj-count' id='point1'>1</span></td><td><p class='coj-normal'>The background to the dispute.</p></td></tr></table>",
    "<table><tr><td><span class='coj-count' id='point2'>2</span></td><td><p class='coj-normal'>The action is unfounded in part.</p></td></tr></table>",
    "<p class='coj-normal'>hereby:</p>",
    "<table><tr><td><p class='coj-normal'>1.</p></td><td><p class='coj-normal'>Annuls Article 1 of the decision;</p></td></tr></table>",
    "<table><tr><td><p class='coj-normal'>2.</p></td><td><p class='coj-normal'>Dismisses the action as to the remainder;</p></td></tr></table>",
    "<p class='coj-sum-title-1'>Table of contents</p>",
    "<table><tbody>",
    "<tr><td> </td><td valign='top'><p class='coj-NTOC2'>I. Background to the dispute</p></td></tr>",
    "<tr><td> </td><td valign='top'><p class='coj-NTOC3'>A. Context</p></td></tr>",
    "<tr><td> </td><td valign='top'><p class='coj-NTOC2'>V. Costs</p></td></tr>",
    "</tbody></table>",
    "</body></html>",
  ].join("");

  test("contents entries are publisher notes, not the operative part", () => {
    const { documentAst } = parseEcjDecisionHtml({
      caseNumber: "T-612/17",
      ecli: undefined,
      court: "General Court",
      decisionDate: undefined,
      decisionType: undefined,
      sourceUrl: undefined,
      celex: "62017TJ0612",
      html,
    });
    const roleOf = (text: string) => {
      const block = documentAst.blocks.find((candidate) =>
        candidate.plainText.endsWith(text),
      );
      return block?.type === "paragraph" ? block.role : undefined;
    };
    expect(roleOf("Annuls Article 1 of the decision;")).toBe("holding");
    expect(roleOf("Dismisses the action as to the remainder;")).toBe("holding");
    expect(roleOf("I. Background to the dispute")).toBe("publisher-note");
    expect(roleOf("A. Context")).toBe("publisher-note");
    expect(roleOf("V. Costs")).toBe("publisher-note");
  });
});
