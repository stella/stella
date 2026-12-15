import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  type BindingPattern,
  type Expression,
  type IdentifierName,
  parseSync,
  type PrivateIdentifier,
  Visitor,
} from "oxc-parser";

// Whether a search page ended, stopped or continues is decided in one place
// per side of the wire. A reader that compares an outcome's `type` or a
// page's reach itself decides it again and can drift from the owner, so
// every other reader asks an owner. The few files that read an outcome's
// kind for another reason are listed below with why.

const ROOT = path.resolve(import.meta.dir, "..");

/**
 * Every file that may read an outcome's kind or a page's reach itself, with
 * how many such reads it holds and why. A new read in one of these files
 * changes its count and has to say why here.
 */
const PERMITTED_READERS = {
  "packages/api-contract/src/search.ts": {
    reads: 5,
    why: "owner: searchPageEnd and toolPageEnd, plus the outcome and phase folds they read",
  },
  "apps/api/src/lib/legal-search/merged-search-part.ts": {
    reads: 3,
    why: "owner: answeredPageOutcome folds a page's reach into the outcome the agent tools answer",
  },
  "packages/cli/src/page-end.ts": {
    reads: 2,
    why: "the published CLI cannot import the private contract; scripts/cli-page-end.test.ts binds it to searchPageEnd",
  },
  "apps/api/src/handlers/case-law/decisions/search-telemetry.ts": {
    reads: 1,
    why: "answeredSearchCallOutcome records a call as partial from an outcome answeredPageOutcome already folded",
  },
  "apps/api/src/handlers/case-law/decisions/search-interpretation.ts": {
    reads: 1,
    why: "whether the partial-match phase read everything: a phase, not a page",
  },
  "apps/api/src/lib/case-law/incomplete-answer-telemetry.ts": {
    reads: 1,
    why: "reads which budget stopped a scan to count it, not whether the page ended",
  },
  "apps/api/src/lib/search/pagination-outcome-projection.ts": {
    reads: 1,
    why: "projects an answered outcome into the hint an agent reads",
  },
} as const satisfies Record<string, { reads: number; why: string }>;

const OUTCOME = "paginationOutcome";
const REACH = "pageReach";
const KIND = "type";
const REACH_VALUES = "SEARCH_PAGE_REACH";
const COMPLETE_OUTCOME = "SEARCH_PAGINATION_COMPLETE";
const MENTIONS = [OUTCOME, REACH, REACH_VALUES, COMPLETE_OUTCOME];
const EQUALITY_OPERATORS = new Set(["===", "!==", "==", "!="]);

/** The expression under parentheses, chains, casts and non-null marks. */
const bare = (node: Expression): Expression =>
  node.type === "ParenthesizedExpression" ||
  node.type === "ChainExpression" ||
  node.type === "TSAsExpression" ||
  node.type === "TSSatisfiesExpression" ||
  node.type === "TSTypeAssertion" ||
  node.type === "TSNonNullExpression"
    ? bare(node.expression)
    : node;

/** The name a member read or a pattern key names, dotted or bracketed. */
const keyName = (key: Expression | IdentifierName | PrivateIdentifier) => {
  if (key.type === "Identifier") {
    return key.name;
  }
  return key.type === "Literal" && typeof key.value === "string"
    ? key.value
    : null;
};

const memberName = (node: Expression): string | null => {
  const read = bare(node);
  return read.type === "MemberExpression" ? keyName(read.property) : null;
};

const isNamed = (node: Expression, name: string): boolean => {
  const read = bare(node);
  return read.type === "Identifier" && read.name === name;
};

const isMemberOf = (node: Expression, objectName: string): boolean => {
  const read = bare(node);
  return read.type === "MemberExpression" && isNamed(read.object, objectName);
};

const isCompleteKind = (node: Expression): boolean =>
  isMemberOf(node, COMPLETE_OUTCOME) && memberName(node) === KIND;

/** The name a pattern binds whole: `r` in `{ pageReach: r = x }`. */
const patternNames = (pattern: BindingPattern): string[] => {
  if (pattern.type === "Identifier") {
    return [pattern.name];
  }
  return pattern.type === "AssignmentPattern" ? patternNames(pattern.left) : [];
};

const patternKeys = (pattern: BindingPattern): string[] =>
  pattern.type === "ObjectPattern"
    ? pattern.properties.flatMap((property) =>
        property.type === "Property" ? (keyName(property.key) ?? []) : [],
      )
    : [];

/**
 * The lines of `source` that decide a page's end themselves: an outcome's
 * kind read by member, bracket or destructuring, a reach compared or
 * switched on, or a comparison against a reach value or the complete
 * outcome's kind. Names bound from an outcome or a reach, by assignment
 * or destructuring anywhere in the file, count as the field itself.
 */
const decidingLinesIn = (file: string, source: string): string[] => {
  if (!MENTIONS.some((mention) => source.includes(mention))) {
    return [];
  }
  const { program } = parseSync(file, source, { sourceType: "module" });
  const outcomeNames = new Set([OUTCOME]);
  const reachNames = new Set([REACH]);
  const isOutcome = (node: Expression) => {
    const read = bare(node);
    return read.type === "Identifier"
      ? outcomeNames.has(read.name)
      : memberName(read) === OUTCOME;
  };
  const isReach = (node: Expression) => {
    const read = bare(node);
    return read.type === "Identifier"
      ? reachNames.has(read.name)
      : memberName(read) === REACH;
  };
  const bindsFrom = (key: string | null, value: BindingPattern) => {
    for (const name of patternNames(value)) {
      if (key === OUTCOME) {
        outcomeNames.add(name);
      }
      if (key === REACH) {
        reachNames.add(name);
      }
    }
  };
  new Visitor({
    VariableDeclarator({ id, init }) {
      if (init === null || id.type !== "Identifier") {
        return;
      }
      if (isOutcome(init)) {
        bindsFrom(OUTCOME, id);
      }
      if (isReach(init)) {
        bindsFrom(REACH, id);
      }
    },
    ObjectPattern({ properties }) {
      for (const property of properties) {
        if (property.type === "Property") {
          bindsFrom(keyName(property.key), property.value);
        }
      }
    },
  }).visit(program);

  const lines = new Set<number>();
  const decides = (start: number) => {
    lines.add(source.slice(0, start).split("\n").length);
  };
  new Visitor({
    MemberExpression(node) {
      if (keyName(node.property) === KIND && isOutcome(node.object)) {
        decides(node.start);
      }
    },
    VariableDeclarator({ id, init, start }) {
      if (init !== null && isOutcome(init) && patternKeys(id).includes(KIND)) {
        decides(start);
      }
    },
    ObjectPattern({ properties }) {
      for (const property of properties) {
        if (
          property.type === "Property" &&
          keyName(property.key) === OUTCOME &&
          patternKeys(property.value).includes(KIND)
        ) {
          decides(property.start);
        }
      }
    },
    BinaryExpression({ left, operator, right, start }) {
      if (
        EQUALITY_OPERATORS.has(operator) &&
        [left, right].some(
          (side) =>
            isReach(side) ||
            isMemberOf(side, REACH_VALUES) ||
            isCompleteKind(side),
        )
      ) {
        decides(start);
      }
    },
    SwitchStatement({ discriminant, start }) {
      if (isReach(discriminant)) {
        decides(start);
      }
    },
    SwitchCase({ test: caseTest, start }) {
      if (
        caseTest !== null &&
        (isMemberOf(caseTest, REACH_VALUES) || isCompleteKind(caseTest))
      ) {
        decides(start);
      }
    },
  }).visit(program);
  const sourceLines = source.split("\n");
  return [...lines]
    .toSorted((a, b) => a - b)
    .map(
      (line) =>
        `${file}:${String(line)}: ${sourceLines[line - 1]?.trim() ?? ""}`,
    );
};

const isProductSource = (file: string): boolean =>
  !/\.(?:test|spec|type-test)\.tsx?$/u.test(file) &&
  !file.includes("/tests/") &&
  !file.includes("/generated/");

const decidingLines = (file: string): string[] =>
  decidingLinesIn(file, readFileSync(path.join(ROOT, file), "utf-8"));

// Read once when the file loads: the scan covers every product source.
const DECIDING_BY_FILE = new Map(
  [
    ...new Bun.Glob("{apps,packages}/*/src/**/*.{ts,tsx}").scanSync({
      cwd: ROOT,
    }),
  ]
    .filter(isProductSource)
    .map((file) => [file, decidingLines(file)] as const),
);

test("only the permitted readers read an outcome kind or a page reach", () => {
  const strays = [...DECIDING_BY_FILE]
    .filter(([file]) => !Object.hasOwn(PERMITTED_READERS, file))
    .flatMap(([, lines]) => lines);
  expect(strays).toEqual([]);
});

test.each(Object.entries(PERMITTED_READERS))(
  "%s holds exactly its permitted reads",
  (file, { reads }) => {
    expect(DECIDING_BY_FILE.get(file)).toHaveLength(reads);
  },
);

test.each([
  [
    "a destructured outcome kind",
    'const { type } = page.paginationOutcome;\nif (type === "complete") {}',
  ],
  [
    "an outcome kind destructured with the page",
    'const { paginationOutcome: { type: kind } } = page;\nconst done = kind === "complete";',
  ],
  [
    "an outcome read by bracket",
    'const done = page["paginationOutcome"]["type"] === "complete";',
  ],
  [
    "an aliased outcome",
    'const outcome = page.paginationOutcome;\nconst done = outcome?.type === "complete";',
  ],
  [
    "an aliased reach",
    'const { pageReach: r } = page;\nif (r !== "reached") {}',
  ],
  ["a reach read by bracket", 'const done = page["pageReach"] === "reached";'],
  [
    "a switch on the reach",
    'switch (pageReach) {\n  case "reached":\n    break;\n}',
  ],
  [
    "a switch on the outcome kind",
    "switch (page.paginationOutcome.type) {\n  default:\n    break;\n}",
  ],
])("the guard sees %s", (_form, source) => {
  expect(decidingLinesIn("fixture.ts", source)).not.toEqual([]);
});

test.each([
  [
    "a page that states its end",
    "const page = { nextCursor: null, paginationOutcome: SEARCH_PAGINATION_COMPLETE, pageReach: SEARCH_PAGE_REACH.REACHED };",
  ],
  [
    "an outcome handed to its owner",
    "const end = searchPageEnd({ nextCursor, paginationOutcome: page.paginationOutcome, reach: page.pageReach });",
  ],
])("the guard leaves %s alone", (_form, source) => {
  expect(decidingLinesIn("fixture.ts", source)).toEqual([]);
});
