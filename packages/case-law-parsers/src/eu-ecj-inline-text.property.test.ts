import { expect, test } from "bun:test";
import fc from "fast-check";

import { parseEcjDecisionHtml as uncheckedParseEcjDecisionHtml } from "@stll/case-law-parsers/eu-ecj";
import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";
import { inlinesToPlainText } from "@stll/case-law-parsers/shared-inlines";
import { assertProperty, propertyTestTimeout } from "@stll/property-testing";

import { PARSER_FIXTURES_DIR } from "./parser-fixtures-dir";

const parseEcjDecisionHtml = guardParser(uncheckedParseEcjDecisionHtml);

const FIXTURES = new URL("eu-ecj/", PARSER_FIXTURES_DIR);

const readFixture = async (name: string): Promise<string> =>
  new TextDecoder().decode(
    Bun.gunzipSync(await Bun.file(new URL(name, FIXTURES)).bytes()),
  );

const parse = (html: string, celex: string) =>
  parseEcjDecisionHtml({
    caseNumber: "property-fixture",
    ecli: undefined,
    court: "Court of Justice",
    decisionDate: undefined,
    decisionType: undefined,
    sourceUrl: undefined,
    language: "en",
    celex,
    html,
  });

type TextBlock = {
  inlines: Parameters<typeof inlinesToPlainText>[0];
  plainText: string;
};

const isTextBlock = (value: object): value is TextBlock =>
  "inlines" in value &&
  Array.isArray(value.inlines) &&
  "plainText" in value &&
  typeof value.plainText === "string";

/** Every node of the tree that carries both inlines and a plain text. */
const textBlocks = (value: unknown): TextBlock[] => {
  if (Array.isArray(value)) {
    return value.flatMap(textBlocks);
  }
  if (value === null || typeof value !== "object") {
    return [];
  }
  const own = isTextBlock(value) ? [value] : [];
  return [
    ...own,
    ...Object.entries(value)
      .filter(([key]) => key !== "inlines")
      .flatMap(([, child]) => textBlocks(child)),
  ];
};

const expectJoinedInlines = (blocks: unknown): void => {
  for (const block of textBlocks(blocks)) {
    expect(block.plainText).toBe(inlinesToPlainText(block.inlines));
    expect(block.plainText).toBe(block.plainText.trim());
    expect(block.plainText).not.toMatch(/ {2}/u);
    // A line reads the same on both sides of a break.
    expect(block.plainText).not.toMatch(/ \n|\n /u);
  }
};

const fixtureNames = [
  ...new Bun.Glob("*.html.gz").scanSync({ cwd: FIXTURES.pathname }),
].toSorted();

test("every published layout is covered", () => {
  expect(fixtureNames.length).toBeGreaterThan(10);
});

test.each(fixtureNames)(
  "published layout %s keeps each block's plain text equal to its joined inlines",
  async (name) => {
    const parsed = parse(await readFixture(name), name.split(".")[0] ?? name);
    expectJoinedInlines(parsed.documentAst.blocks);
  },
);

type Token =
  | { type: "word"; text: string }
  | { type: "gap"; text: string }
  | { type: "break" };

const token = fc.oneof(
  fc
    .constantFrom("Article", "267", "TFEU", "l'arrêt", "Dz.U.", "§", "Hof")
    .map((text): Token => ({ type: "word", text })),
  fc
    .constantFrom(" ", "  ", "\n\t", " ", "   ", "\t")
    .map((text): Token => ({ type: "gap", text })),
  fc.constant<Token>({ type: "break" }),
);

const WRAPPERS = [
  ["<span>", "</span>"],
  ['<span class="bold">', "</span>"],
  ['<span class="italic">', "</span>"],
  ["<em>", "</em>"],
] as const;

type Tree = { tokens: Token[] } | { wrapper: number; children: Tree[] };

const tree: fc.Arbitrary<Tree> = fc.letrec<{ node: Tree }>((tie) => ({
  node: fc.oneof(
    { depthSize: "small", withCrossShrink: true },
    fc.array(token, { maxLength: 4 }).map((tokens): Tree => ({ tokens })),
    fc.record({
      wrapper: fc.integer({ min: 0, max: WRAPPERS.length - 1 }),
      children: fc.array(tie("node"), { maxLength: 3 }),
    }),
  ),
})).node;

const renderTree = (node: Tree): string => {
  if ("tokens" in node) {
    return node.tokens
      .map((part) => (part.type === "break" ? "<br/>" : part.text))
      .join("");
  }
  const [open, close] = WRAPPERS[node.wrapper] ?? WRAPPERS[0];
  return `${open}${node.children.map(renderTree).join("")}${close}`;
};

const treeText = (node: Tree): string =>
  "tokens" in node
    ? node.tokens
        .map((part) => (part.type === "break" ? "\n" : part.text))
        .join("")
    : node.children.map(treeText).join("");

const words = (text: string): string[] =>
  text.split(/\s+/u).filter((word) => word !== "");

const MARKER = "qzmarker";
const ANCHOR = '<p class="normal">sekretarz';

test(
  "nested and whitespace-only wrappers keep plain text equal to the joined inlines",
  async () => {
    const page = await readFixture("62017CJ0258.pl.html.gz");
    expect(page).toContain(ANCHOR);
    assertProperty(
      "nested and whitespace-only wrappers keep plain text equal to the joined inlines",
      fc.property(tree, tree, (before, after) => {
        const body = `${renderTree(before)} ${MARKER} ${renderTree(after)}`;
        const html = page.replace(
          ANCHOR,
          () => `<p class="normal">${body}</p>${ANCHOR}`,
        );
        const blocks = parse(html, "62017CJ0258").documentAst.blocks;
        expectJoinedInlines(blocks);
        const probe = textBlocks(blocks).find((block) =>
          block.plainText.includes(MARKER),
        );
        expect(probe).toBeDefined();
        expect(words(probe?.plainText ?? "")).toEqual(
          words(`${treeText(before)} ${MARKER} ${treeText(after)}`),
        );
      }),
      { numRuns: 120 },
    );
  },
  propertyTestTimeout(60_000),
);
