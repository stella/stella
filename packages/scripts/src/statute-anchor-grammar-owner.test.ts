import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { STATUTE_ANCHOR_SCHEMES } from "@stll/api-contract/statute-anchor-schemes";
import { regExpEscape } from "@stll/text-normalize";

import {
  type Expression,
  isKeyValueProperty,
  type Node,
  parseSource,
  templateElementText,
  type TemplateLiteral,
  walk,
} from "./syntax-tree";

/**
 * Statute anchor grammar has one owner: the publisher scheme in
 * `packages/legal-ast/src/statute-anchor-scheme.ts`. Every other reading of
 * an anchor's path goes through it, so no surface can cut a Slov-Lex
 * `paragraf-36.pismeno-a` on e-Sbírka's `-`, or a US `s2000e-2/a` on a
 * section number's hyphen.
 *
 * This guard parses the production sources that read statute anchors and
 * fails where one states a separator (`-`, `.`, `/`, `~`) next to an
 * anchor:
 *
 * - a separator literal or a regular expression handed to a string method
 *   of an anchor (`anchorId.split("-")`), except whitespace normalization;
 * - a string method handed an anchor joined to a separator
 *   (`` child.startsWith(`${parentAnchor}-`) ``);
 * - an anchor joined to nothing but a separator (`` `-${anchorId}` ``,
 *   `anchor + "."`), which only a path step needs;
 * - a separator literal in a binding that names anchors
 *   (`ANCHOR_SEPARATORS = ["-", "/"]`).
 *
 * "Anchor" is any expression or binding whose source text names one, which
 * is how every anchor value in these trees is named. A template that joins
 * an anchor into a key or an id (`` `${anchor}-${start}` ``) reads no path,
 * so it passes.
 *
 * It also fails where a legal-atlas source writes a segment kind prefix a
 * scheme declares (`par_`, `pismeno-`) in a string, a template or a regular
 * expression: citation profiles and grammars mint anchors through the
 * scheme's kinds, so they cannot disagree with it.
 */

const repositoryRoot = path.resolve(import.meta.dirname, "../../..");

const SCANNED_ROOTS = [
  "packages/legal-ast/src",
  "packages/legal-atlas/src",
  "packages/decision-reader/src",
  "packages/mcp-apps/src",
  "apps/api/src",
  "apps/web/src",
] as const;

const OWNER = "packages/legal-ast/src/statute-anchor-scheme.ts";

/** Tests, fixtures and generated output state anchors as data, not grammar. */
const isProductionSource = (file: string): boolean =>
  !/\.(?:test|spec|test-helper|fixtures)\.tsx?$|\.gen\.ts$|\.d\.ts$/u.test(
    file,
  ) &&
  !/(?:^|\/)(?:__fixtures__|fixtures|__snapshots__|generated|tests)\//u.test(
    file,
  );

const ANCHOR_NAME = /anchor/iu;
const SEPARATOR_ONLY = /^[-./~]+$/u;
const OPENS_OR_CLOSES_WITH_SEPARATOR = /^[-./~]|[-./~]$/u;

const STRING_METHODS = new Set([
  "endsWith",
  "includes",
  "indexOf",
  "lastIndexOf",
  "match",
  "matchAll",
  "replace",
  "replaceAll",
  "search",
  "split",
  "startsWith",
]);

type Source = { text: string };

const textOf = (node: Node, { text }: Source) =>
  text.slice(node.start, node.end);

const namesAnchor = (node: Node, source: Source): boolean =>
  ANCHOR_NAME.test(textOf(node, source));

/** The value of a string literal or a template without substitutions. */
const plainString = (node: Node | undefined): string | undefined => {
  if (node?.type === "Literal") {
    return typeof node.value === "string" ? node.value : undefined;
  }
  return node?.type === "TemplateLiteral" && node.expressions.length === 0
    ? node.quasis.map(templateElementText).join("")
    : undefined;
};

/** A template with substitutions, as TypeScript's `TemplateExpression`. */
const isTemplateExpression = (node: Node): node is TemplateLiteral =>
  node.type === "TemplateLiteral" && node.expressions.length > 0;

/** A regular expression literal's source text, `/body/flags`. */
const regExpText = (node: Node | undefined): string | undefined =>
  node?.type === "Literal" && "regex" in node
    ? (node.raw ?? undefined)
    : undefined;

const templateTexts = (node: TemplateLiteral): string[] =>
  node.quasis.map(templateElementText);

/** Whether a template joins an anchor-named value to a separator. */
const joinsAnchorToSeparator = (
  node: TemplateLiteral,
  source: Source,
): boolean => {
  const texts = templateTexts(node);
  return node.expressions.some(
    (expression, index) =>
      namesAnchor(expression, source) &&
      (/[-./~]$/u.test(texts[index] ?? "") ||
        /^[-./~]/u.test(texts[index + 1] ?? "")),
  );
};

/** `` `-${anchorId}` ``: one anchor and nothing but a separator around it. */
const isAnchorPathStep = (node: TemplateLiteral, source: Source): boolean => {
  const [expression] = node.expressions;
  const texts = templateTexts(node).filter((text) => text !== "");
  return (
    node.expressions.length === 1 &&
    expression !== undefined &&
    namesAnchor(expression, source) &&
    texts.length > 0 &&
    texts.every((text) => SEPARATOR_ONLY.test(text))
  );
};

// Accept only whitespace atoms, their repetition, and edge anchors for trimming.
// Negated classes and mixed tokens must still reach the grammar guard.
const WHITESPACE_BRANCH =
  /^\^?(?:(?:\\[stnrfv]|[ \t\n\r\f\v]|\[(?:\\[stnrfv]|[ \t\n\r\f\v])+\])(?:[+*?]|\{\d+(?:,\d*)?\})?)+\$?$/u;

/** A non-computed method name: `split` in `anchor.split(…)`. */
const methodName = (callee: Node): string | undefined =>
  callee.type === "MemberExpression" &&
  !callee.computed &&
  callee.property.type === "Identifier"
    ? callee.property.name
    : undefined;

const isWhitespaceNormalization = (call: {
  callee: Node;
  arguments: readonly Node[];
}): boolean => {
  const name = methodName(call.callee);
  if (name === undefined || !["replace", "replaceAll"].includes(name)) {
    return false;
  }
  const pattern = regExpText(call.arguments.at(0));
  const replacement = plainString(call.arguments.at(1));
  if (
    pattern === undefined ||
    replacement === undefined ||
    !/^\s*$/u.test(replacement)
  ) {
    return false;
  }
  const body = pattern.slice(1, pattern.lastIndexOf("/"));
  return body.split("|").every((branch) => WHITESPACE_BRANCH.test(branch));
};

type SeparatorArgumentOptions = {
  argument: Node;
  receiverNamesAnchor: boolean;
  source: Source;
};

/** An argument that states a separator to a string method reading an anchor. */
const isSeparatorArgument = ({
  argument,
  receiverNamesAnchor,
  source,
}: SeparatorArgumentOptions): boolean => {
  const plain = plainString(argument);
  if (plain !== undefined) {
    return receiverNamesAnchor && SEPARATOR_ONLY.test(plain);
  }
  if (regExpText(argument) !== undefined) {
    return receiverNamesAnchor;
  }
  if (isTemplateExpression(argument)) {
    return (
      joinsAnchorToSeparator(argument, source) ||
      (receiverNamesAnchor &&
        templateTexts(argument)
          .filter((text) => text !== "")
          .some((text) => OPENS_OR_CLOSES_WITH_SEPARATOR.test(text)))
    );
  }
  return false;
};

/** An identifier, a property read or a call: a value, never prose. */
const isValueExpression = (node: Expression): boolean => {
  const value = node.type === "ChainExpression" ? node.expression : node;
  return (
    value.type === "Identifier" ||
    value.type === "MemberExpression" ||
    value.type === "CallExpression"
  );
};

/** The name a declaration or property binds, when it is one. */
const boundName = (node: Node, parent: Node | undefined): Node | null => {
  if (node.type === "VariableDeclarator" && node.init !== null) {
    return node.id;
  }
  return isKeyValueProperty(node, parent) ? node.key : null;
};

/** Whether any string literal under `node` is a separator alone. */
const holdsSeparatorLiteral = (node: Node): boolean => {
  let found = false;
  walk(node, (child) => {
    const plain = child === node ? undefined : plainString(child);
    found ||= plain !== undefined && SEPARATOR_ONLY.test(plain);
    return found ? "skip-children" : undefined;
  });
  return found;
};

type Finding = { file: string; line: number; text: string };

/** Each place a source states a separator next to an anchor. */
const grammarFindings = (file: string, text: string): Finding[] => {
  const parsed = parseSource(file, text);
  const source = { text };
  const findings: Finding[] = [];
  const report = (node: Node) => {
    findings.push({
      file,
      line: parsed.locate(node.start).line,
      text: textOf(node, source).split("\n").at(0) ?? "",
    });
  };
  walk(parsed.program, (node, ancestors) => {
    if (node.type === "CallExpression") {
      const { callee } = node;
      const name = methodName(callee);
      const argument = node.arguments.at(0);
      if (
        callee.type === "MemberExpression" &&
        name !== undefined &&
        STRING_METHODS.has(name) &&
        !isWhitespaceNormalization(node) &&
        argument !== undefined &&
        isSeparatorArgument({
          argument,
          receiverNamesAnchor: namesAnchor(callee.object, source),
          source,
        })
      ) {
        report(node);
      }
    }
    if (isTemplateExpression(node) && isAnchorPathStep(node, source)) {
      report(node);
    }
    if (
      node.type === "BinaryExpression" &&
      node.operator === "+" &&
      [
        [node.left, node.right],
        [node.right, node.left],
      ].some(([anchor, other]) => {
        const separator = plainString(other);
        return (
          anchor !== undefined &&
          isValueExpression(anchor) &&
          namesAnchor(anchor, source) &&
          separator !== undefined &&
          OPENS_OR_CLOSES_WITH_SEPARATOR.test(separator)
        );
      })
    ) {
      report(node);
    }
    const name = boundName(node, ancestors.at(-1));
    if (
      name !== null &&
      namesAnchor(name, source) &&
      holdsSeparatorLiteral(node)
    ) {
      report(node);
    }
    return undefined;
  });
  return findings;
};

const productionSources = (): string[] =>
  SCANNED_ROOTS.flatMap((root) =>
    [
      ...new Bun.Glob(`${root}/**/*.{ts,tsx}`).scanSync({
        cwd: repositoryRoot,
      }),
    ].filter((file) => file !== OWNER && isProductionSource(file)),
  ).toSorted();

/**
 * Every segment kind prefix a publisher scheme declares (`par_`,
 * `pismeno-`), read off the schemes so a new publisher is guarded too.
 */
const KIND_PREFIXES = [
  ...new Set(
    Object.values(STATUTE_ANCHOR_SCHEMES).flatMap((scheme) =>
      scheme.type === "listed"
        ? Object.values(scheme.kinds).map(
            (kind) => `${kind}${scheme.kindSeparator}`,
          )
        : [],
    ),
  ),
];

/** A kind prefix opening a token: `par_1`, not `spar_1`. */
const KIND_PREFIX = new RegExp(
  `(?<![\\p{L}\\p{N}_])(?:${KIND_PREFIXES.map((prefix) => regExpEscape(prefix)).join("|")})`,
  "u",
);

/**
 * Sources that mint a citation identity of their own, not a publisher's
 * anchor, whose kinds may coincide with a publisher's.
 */
const OWN_CITATION_IDENTITY_SOURCES = {
  "packages/legal-atlas/src/eu-provision-citations.ts":
    "EU citation identities (`art_5-par_1-pt_a`) are minted here; EUR-Lex links stop at the article.",
} as const satisfies Record<string, string>;

const isOwnCitationIdentitySource = (file: string): boolean =>
  Object.hasOwn(OWN_CITATION_IDENTITY_SOURCES, file);

const KIND_PREFIX_ROOT = "packages/legal-atlas/src";

/** Each string, template part or regular expression that opens with a kind prefix. */
const kindPrefixFindings = (file: string, text: string): Finding[] => {
  const parsed = parseSource(file, text);
  const findings: Finding[] = [];
  const literalTexts = (node: Node): string[] => {
    if (isTemplateExpression(node)) {
      return templateTexts(node);
    }
    const literal = plainString(node) ?? regExpText(node);
    return literal === undefined ? [] : [literal];
  };
  walk(parsed.program, (node) => {
    if (literalTexts(node).some((part) => KIND_PREFIX.test(part))) {
      findings.push({
        file,
        line: parsed.locate(node.start).line,
        text: text.slice(node.start, node.end).split("\n").at(0) ?? "",
      });
    }
  });
  return findings;
};

const kindPrefixSources = (): string[] =>
  [
    ...new Bun.Glob(`${KIND_PREFIX_ROOT}/**/*.ts`).scanSync({
      cwd: repositoryRoot,
    }),
  ]
    .filter(
      (file) => isProductionSource(file) && !isOwnCitationIdentitySource(file),
    )
    .toSorted();

describe("statute anchor grammar", () => {
  // timeout: parses every production source of five trees that names an anchor.
  test("is stated only by the publisher scheme", () => {
    const findings = productionSources().flatMap((file) => {
      const text = readFileSync(path.join(repositoryRoot, file), "utf-8");
      // Only a source that names an anchor can state its grammar.
      return ANCHOR_NAME.test(text) ? grammarFindings(file, text) : [];
    });
    expect(findings).toEqual([]);
  }, 60_000);

  test("the guard reaches every hand-coded shape it bans", () => {
    // The shapes the scheme replaced, as they were written before it.
    const banned = [
      'const NESTED_ANCHOR_SEPARATORS = ["-", "/"] as const;',
      'const parts = anchorId.split("-");',
      'const parts = block.anchorId.split(".");',
      "const parts = anchor.split(/[-.]/u);",
      `const nested = child.startsWith(\`\${parent.anchorId}-\`);`,
      `const suffix = \`-\${requestedAnchorId}\`;`,
      'const value = anchorId.replace(/~\\d+$/u, "");',
      'const child = parentAnchor + ".";',
      'const scheme = { anchorSeparator: "." };',
    ];
    expect(
      banned.map(
        (line) => grammarFindings("probe.ts", line).length > 0 && line,
      ),
    ).toEqual(banned);
    // A selector, a key or prose that merely carries an anchor is no grammar.
    expect(
      grammarFindings(
        "probe.tsx",
        [
          `const selector = \`[data-anchor="\${CSS.escape(anchorId)}"]\`;`,
          `const key = \`\${row.anchor}-\${String(row.spanStart)}\`;`,
          "const parts = anchor.split(separator);",
          'const hint = "Pick an anchor from the outline. " + "-";',
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  test("its segment kinds are stated in legal-atlas only through the scheme", () => {
    const sources = kindPrefixSources();
    // The grammars (Czech and Slovak) and both citation profiles mint anchors.
    expect(sources).toEqual(
      expect.arrayContaining([
        "packages/legal-atlas/src/cz-provision-citation-profile.ts",
        "packages/legal-atlas/src/provision-citation-grammars.ts",
        "packages/legal-atlas/src/provision-citation-resolve.ts",
        "packages/legal-atlas/src/sk-provision-citation-profile.ts",
      ]),
    );
    const findings = sources.flatMap((file) =>
      kindPrefixFindings(
        file,
        readFileSync(path.join(repositoryRoot, file), "utf-8"),
      ),
    );
    expect(findings).toEqual([]);
    // Each exemption still states a prefix, or it has to go.
    for (const file of Object.keys(OWN_CITATION_IDENTITY_SOURCES)) {
      expect({
        file,
        statesPrefix:
          kindPrefixFindings(
            file,
            readFileSync(path.join(repositoryRoot, file), "utf-8"),
          ).length > 0,
      }).toEqual({ file, statesPrefix: true });
    }
  });

  test("the kind-prefix guard reaches every hand-coded shape it bans", () => {
    // The shapes the profiles and the Czech grammar wrote before the scheme.
    const banned = [
      `const section = (value) => \`par_\${value}\`;`,
      `const letter = (value) => \`pismeno-\${value}\`;`,
      'const level = { anchorMarker: "odst_" };',
      "const parse = /^paragraf-(?<section>\\d+)$/u;",
      // A raw template keeps an invalid escape's text, as TypeScript reads it.
      `const marker = (value) => String.raw\`\\x par_\${value}\`;`,
    ];
    expect(
      banned.map(
        (line) => kindPrefixFindings("probe.ts", line).length > 0 && line,
      ),
    ).toEqual(banned);
    // A kind word in prose or a citation marker is no anchor segment.
    expect(
      kindPrefixFindings(
        "probe.ts",
        [
          "const marker = String.raw`bod(?![\\p{L}])`;",
          'const term = "odst.";',
          'const word = "spar_1";',
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  test("distinguishes whitespace normalization from anchor grammar", () => {
    const normalizations = [
      String.raw`anchor.replaceAll(/\s+/gu, " ")`,
      String.raw`anchor.replace(/[ \t\n]+/g, " ")`,
      String.raw`anchor.replace(/^\s+|\s+$/g, "")`,
      String.raw`anchor.replaceAll(/\t{2,}/g, "\t")`,
    ];
    for (const normalization of normalizations) {
      expect(grammarFindings("probe.ts", normalization)).toEqual([]);
    }
    const grammar = [
      String.raw`anchor.match(/§\s*(\d+)/u)`,
      String.raw`anchor.replace(/\s*§\s*/u, "")`,
      String.raw`anchor.replace(/[^\s]+/g, "")`,
      String.raw`anchor.replace(/[\s\d]+/g, " ")`,
      String.raw`anchor.replace(/\s+/g, "-")`,
      String.raw`anchor.split(/\s+/g)`,
    ];
    for (const expression of grammar) {
      expect(grammarFindings("probe.ts", expression)).toEqual([
        { file: "probe.ts", line: 1, text: expression },
      ]);
    }
  });

  test("scans the trees that read statute anchors", () => {
    const sources = productionSources();
    for (const root of SCANNED_ROOTS) {
      expect({
        root,
        scanned: sources.some((file) => file.startsWith(`${root}/`)),
      }).toEqual({ root, scanned: true });
    }
    expect(sources).toContain("packages/legal-ast/src/provision-preview.ts");
    expect(sources).not.toContain(OWNER);
  });
});
