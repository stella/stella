// Proves a local owner boundary, not SQL data flow: in the citation library
// modules every read of `case_law_decisions` names its role by its alias. A
// role alias holds only with the conditions that bind it to its role, and any
// other alias is a candidate holder, which applies `resolvableHolderSql` to
// it in the same SQL template. The owner call and a role binding each stand
// as their own AND conjunct of a WHERE or JOIN ON: under NOT, OR or IS NOT,
// or in a bracketed group of them, the rule reads them as absent, failing
// closed. Text in `sql.raw` is SQL too. A decision its publisher
// removed keeps its row, key, ECLI, court and date, so a candidate read
// without the owner would let it answer citations again.
import type { Plugin } from "@oxlint/plugins";

import {
  filenameForContext,
  getPropertyName,
  isAstNode,
  isFileIn,
  isIdentifier,
  isTestFile,
  resolveImport,
  staticStringValue,
  unwrapExpression,
} from "./utils.ts";
import type { AstNode } from "./utils.ts";

const RULE_NAME = "citation-holder-read-owner";
const OWNER_MODULE = "apps/api/src/lib/case-law/citation-resolution";
const OWNER = "resolvableHolderSql";
const SCHEMA_MODULE = "apps/api/src/db/schema";
const TABLE = "caseLawDecisions";

/** The owner naming the decision that answers for a row. */
const CANONICAL_MODULE = "apps/api/src/lib/case-law/decision-alias";
const CANONICAL = "canonicalDecisionIdSql";

/**
 * Aliases that read a decision in a role other than a candidate holder, each
 * with the conditions that bind it to that role, all of which the same
 * template must state. Every other alias is a candidate. An interpolation a
 * condition captures is one `bindsRole` accepts for the alias.
 */
const ROLE_BINDINGS: ReadonlyMap<string, readonly RegExp[]> = new Map([
  // The decision whose text cites.
  [
    "citing",
    [
      /\bciting\.id\s*=\s*(?:[A-Za-z_][A-Za-z0-9_]*\.citing_decision_id\b|@@(?<marker>\d+)@@(?:::uuid)?)/gu,
    ],
  ],
  // The decision an arrival came from, read for its own source.
  [
    "arriving_decision",
    [/\barriving_decision\.id\s*=\s*arriving\.decision_id\b/gu],
  ],
  // A citation's current target, or a retired copy of it, reopened whatever
  // its state.
  [
    "linked",
    [
      /\blinked\.id\s*=\s*[A-Za-z_][A-Za-z0-9_]*\.cited_decision_id\b|\bcited_decision_id\s*=\s*@@(?<marker>\d+)@@/gu,
    ],
  ],
  // The row a key is stated on, which may be a retired copy: the decision
  // that answers for it is the candidate, and a removed row states nothing.
  [
    "stating",
    [
      /(?<holder>@@\d+@@|\b[A-Za-z_][A-Za-z0-9_]*)\.id\s*=\s*@@(?<marker>\d+)@@/gu,
      /\bstating\.redacted_at\s+IS\s+NULL\b/gu,
    ],
  ],
]);

/** The one interpolation a citing decision's id may be bound to. */
const CITING_DECISION_ID = "citingDecisionId";

/** Words that may follow a relation in place of an alias. */
const SQL_KEYWORDS: ReadonlySet<string> = new Set([
  "cross",
  "full",
  "group",
  "inner",
  "join",
  "lateral",
  "left",
  "limit",
  "natural",
  "on",
  "order",
  "returning",
  "right",
  "set",
  "union",
  "using",
  "where",
]);

/**
 * The template's SQL with comments and string literals blanked to `#`, so
 * neither a word nor a bracket inside them is read as SQL. Positions keep.
 */
const sanitizedSql = (text: string): string =>
  text
    .replaceAll(/--[^\n]*/gu, (comment) => "#".repeat(comment.length))
    .replaceAll(/'(?:[^']|'')*'/gu, (literal) => "#".repeat(literal.length));

/** The bracket depth at each position; a bracket has its outer depth. */
const depthsOf = (text: string): number[] => {
  const depths: number[] = [];
  let depth = 0;
  for (const character of text) {
    if (character === ")") {
      depth -= 1;
    }
    depths.push(depth);
    if (character === "(") {
      depth += 1;
    }
  }
  return depths;
};

/** Words that end a conjunct on its right. */
const CONJUNCT_END =
  /^\s*(?:$|(?:AND|WHERE|ON|JOIN|INNER|LEFT|RIGHT|FULL|CROSS|ORDER|GROUP|HAVING|LIMIT|OFFSET|UNION|RETURNING|WINDOW)\b)/iu;
/** What a conjunct may follow at its left, read back from the conjunct. */
const CONJUNCT_START = /(?:^|\b(?:AND|WHERE|ON))$/iu;

/**
 * Whether `[start, end)` of `text` stands as its own AND conjunct of a WHERE
 * or JOIN ON: alone between its delimiters, in a chain with no OR at its
 * depth, and, inside brackets, with the bracketed group itself such a
 * conjunct. A filter under NOT, OR or IS NOT, or a bracketed group of them,
 * is not one; a filter in no WHERE or ON is not one either.
 */
const standsAsConjunct = (
  text: string,
  depths: readonly number[],
  start: number,
  end: number,
): boolean => {
  const depth = depths[start] ?? 0;
  let open = start - 1;
  while (open >= 0 && !(text[open] === "(" && depths[open] === depth - 1)) {
    open -= 1;
  }
  let close = end;
  while (
    close < text.length &&
    !(text[close] === ")" && depths[close] === depth - 1)
  ) {
    close += 1;
  }
  // By UTF-16 index, the unit `depths` is measured in.
  const level = (from: number, to: number): string => {
    let kept = "";
    for (let index = from; index < to; index += 1) {
      kept += depths[index] === depth ? (text[index] ?? "") : "#";
    }
    return kept;
  };
  const before = level(open + 1, start);
  const after = level(end, close);
  if (
    /\bOR\b/iu.test(`${before} ${after}`) ||
    !CONJUNCT_START.test(before.trimEnd()) ||
    !CONJUNCT_END.test(after)
  ) {
    return false;
  }
  if (/\b(?:WHERE|ON)\b/iu.test(before)) {
    return true;
  }
  // A bracketed boolean group: the group must itself be a conjunct.
  return depth > 0 && open >= 0
    ? standsAsConjunct(text, depths, open, close + 1)
    : false;
};

/** Table metadata reads, which read no row. */
const METADATA_CALLS: ReadonlySet<string> = new Set([
  "getColumns",
  "getTableColumns",
  "getTableName",
]);

/** An alias as a template states it: a literal name or an interpolated binding. */
type Alias = { kind: "literal" | "binding"; name: string };

const sameAlias = (left: Alias, right: Alias): boolean =>
  left.kind === right.kind && left.name === right.name;

/** `sql.raw("alias")`, or a bare binding such as `${holder}`. */
const aliasOfExpression = (node: unknown): Alias | null => {
  const expression = unwrapExpression(node);
  if (isIdentifier(expression)) {
    return { kind: "binding", name: expression.name };
  }
  if (
    !isAstNode(expression) ||
    expression.type !== "CallExpression" ||
    !Array.isArray(expression.arguments)
  ) {
    return null;
  }
  const callee = unwrapExpression(expression.callee);
  if (
    !isAstNode(callee) ||
    callee.type !== "MemberExpression" ||
    getPropertyName(callee.property) !== "raw"
  ) {
    return null;
  }
  const name = staticStringValue(expression.arguments.at(0));
  return name === null ? null : { kind: "literal", name };
};

/**
 * Whether an interpolation is the one that binds `alias` to its role: the
 * citing decision's id, or the canonical decision of the aliased row.
 */
const bindsRole = (
  context: Parameters<typeof resolveImport>[0],
  alias: string,
  node: unknown,
): boolean => {
  const expression = unwrapExpression(node);
  if (alias === "citing") {
    return isIdentifier(expression, CITING_DECISION_ID);
  }
  if (
    !isAstNode(expression) ||
    expression.type !== "CallExpression" ||
    !Array.isArray(expression.arguments)
  ) {
    return false;
  }
  const owner = resolveImport(context, unwrapExpression(expression.callee));
  const named = aliasOfExpression(expression.arguments.at(0));
  return (
    owner?.moduleId === CANONICAL_MODULE &&
    owner.imported === CANONICAL &&
    named?.kind === "literal" &&
    named.name === `${alias}.id`
  );
};

const quasiText = (quasi: unknown): string | null =>
  isAstNode(quasi) &&
  typeof quasi.value === "object" &&
  quasi.value !== null &&
  "raw" in quasi.value &&
  typeof quasi.value.raw === "string"
    ? quasi.value.raw
    : null;

/** The alias a relation interpolated at `index` is read under. */
const aliasAfter = (
  quasis: readonly unknown[],
  expressions: readonly unknown[],
  index: number,
): Alias | null => {
  const after = quasiText(quasis.at(index + 1));
  if (after === null) {
    return null;
  }
  if (/^\s+$/u.test(after)) {
    return aliasOfExpression(expressions.at(index + 1));
  }
  const name = /^\s+(?:AS\s+)?([A-Za-z_][A-Za-z0-9_]*)\b/iu.exec(after)?.[1];
  return name === undefined || SQL_KEYWORDS.has(name.toLowerCase())
    ? null
    : { kind: "literal", name };
};

/**
 * Whether a reference to the table can read its rows outside a SQL template:
 * anything but an import, a type position, a tagged template's own
 * interpolation (read by the template visitor), a column, or a metadata call.
 */
const readsRows = (node: AstNode, parent: AstNode): boolean => {
  if (
    parent.type === "ImportSpecifier" ||
    parent.type === "TSTypeQuery" ||
    parent.type === "TSQualifiedName"
  ) {
    return false;
  }
  if (parent.type === "TemplateLiteral") {
    return !(
      isAstNode(parent.parent) &&
      parent.parent.type === "TaggedTemplateExpression"
    );
  }
  if (parent.type === "MemberExpression") {
    return parent.object !== node || Boolean(parent.computed);
  }
  if (parent.type === "CallExpression") {
    const callee = unwrapExpression(parent.callee);
    return !(
      isIdentifier(callee) &&
      METADATA_CALLS.has(callee.name) &&
      Array.isArray(parent.arguments) &&
      parent.arguments.at(0) === node
    );
  }
  return true;
};

export default {
  meta: { name: RULE_NAME },
  rules: {
    [RULE_NAME]: {
      meta: {
        type: "problem",
        schema: [],
        messages: {
          literalTable:
            "Interpolate the schema table (`caseLawDecisions`) instead of naming case_law_decisions in SQL text here, so the read is held to its role.",
          ownerNotConjunct:
            "`resolvableHolderSql` stands as its own AND conjunct of the WHERE or JOIN ON that reads the holder: under NOT, OR or IS NOT, or in a bracketed group of them, it no longer keeps a removed decision out.",
          missingOwner:
            "A candidate holder read of case_law_decisions applies `resolvableHolderSql(<its alias>)` from apps/api/src/lib/case-law/citation-resolution.ts in the same SQL template: a decision its publisher removed keeps its row and must never answer a citation. A read in another role uses its role alias (citing, arriving_decision, linked, stating) and the conditions that bind it.",
          unnamedRole:
            "Read case_law_decisions here only in a SQL template, with the table followed by an alias that names its role: a candidate holder alias with `resolvableHolderSql(<alias>)`, or a role alias (citing, arriving_decision, linked, stating) with the conditions that bind it.",
        },
      },
      createOnce(context) {
        const isTable = (node: unknown): boolean => {
          const binding = resolveImport(context, node);
          return (
            binding?.imported === TABLE &&
            binding.moduleId.startsWith(SCHEMA_MODULE)
          );
        };
        const isOwnerCall = (node: unknown): node is AstNode => {
          const call = unwrapExpression(node);
          if (!isAstNode(call) || call.type !== "CallExpression") {
            return false;
          }
          const callee = unwrapExpression(call.callee);
          const binding = resolveImport(context, callee);
          if (binding !== null) {
            return (
              binding.moduleId === OWNER_MODULE && binding.imported === OWNER
            );
          }
          return (
            isIdentifier(callee, OWNER) &&
            isFileIn(context, [`${OWNER_MODULE}.ts`])
          );
        };
        const ownerAliases = (expressions: readonly unknown[]): Alias[] =>
          expressions.flatMap((expression) => {
            if (!isOwnerCall(expression)) {
              return [];
            }
            const call = unwrapExpression(expression);
            const alias =
              isAstNode(call) && Array.isArray(call.arguments)
                ? aliasOfExpression(call.arguments.at(0))
                : null;
            return alias === null ? [] : [alias];
          });
        return {
          before() {
            return !isTestFile(filenameForContext(context));
          },
          TaggedTemplateExpression(node) {
            const quasi = isAstNode(node) ? node.quasi : null;
            if (
              !isAstNode(quasi) ||
              !Array.isArray(quasi.quasis) ||
              !Array.isArray(quasi.expressions)
            ) {
              return;
            }
            const { quasis, expressions } = quasi;
            const texts = quasis.map((part) => quasiText(part) ?? "");
            const raw = texts
              .map((part, index) =>
                index < expressions.length
                  ? `${part}@@${String(index)}@@`
                  : part,
              )
              .join("");
            const text = sanitizedSql(raw);
            const depths = depthsOf(text);
            if (
              /\bcase_law_decisions\b/u.test(raw.replaceAll(/--[^\n]*/gu, ""))
            ) {
              context.report({ node, messageId: "literalTable" });
            }
            /** Whether interpolation `index` stands as its own conjunct. */
            const conjunct = (index: number): boolean => {
              const marker = `@@${String(index)}@@`;
              const start = text.indexOf(marker);
              return (
                start !== -1 &&
                standsAsConjunct(text, depths, start, start + marker.length)
              );
            };
            const ownerIndexes = expressions.flatMap((expression, index) =>
              isOwnerCall(expression) ? [index] : [],
            );
            for (const index of ownerIndexes) {
              const expression = expressions.at(index);
              if (isAstNode(expression) && !conjunct(index)) {
                context.report({
                  node: expression,
                  messageId: "ownerNotConjunct",
                });
              }
            }
            const owned = ownerAliases(expressions);
            const ownsDecision = (left: string): boolean => {
              const alias = left.startsWith("@@")
                ? aliasOfExpression(expressions.at(Number(left.slice(2, -2))))
                : ({ kind: "literal", name: left } as const);
              return (
                alias !== null &&
                owned.some((candidate) => sameAlias(candidate, alias)) &&
                expressions.some((expression, index) => {
                  if (!isTable(expression)) {
                    return false;
                  }
                  const read = aliasAfter(quasis, expressions, index);
                  return read !== null && sameAlias(read, alias);
                })
              );
            };
            /** Whether the template binds `alias` to its role, in conjuncts. */
            const bound = (alias: string): boolean => {
              const conditions = ROLE_BINDINGS.get(alias);
              if (conditions === undefined) {
                return false;
              }
              return conditions.every((condition) =>
                [...text.matchAll(condition)].some((match) => {
                  const holder = match.groups?.holder;
                  if (holder !== undefined && !ownsDecision(holder)) {
                    return false;
                  }
                  const marker = match.groups?.marker;
                  if (
                    marker !== undefined &&
                    !bindsRole(context, alias, expressions.at(Number(marker)))
                  ) {
                    return false;
                  }
                  return standsAsConjunct(
                    text,
                    depths,
                    match.index,
                    match.index + match[0].length,
                  );
                }),
              );
            };
            // An owner that is no conjunct is reported above, once.
            for (const [index, expression] of expressions.entries()) {
              if (!isTable(expression) || !isAstNode(expression)) {
                continue;
              }
              const alias = aliasAfter(quasis, expressions, index);
              if (alias === null) {
                context.report({ node: expression, messageId: "unnamedRole" });
                continue;
              }
              if (alias.kind === "literal" && bound(alias.name)) {
                continue;
              }
              if (!owned.some((candidate) => sameAlias(candidate, alias))) {
                context.report({ node: expression, messageId: "missingOwner" });
              }
            }
          },
          CallExpression(node) {
            // `sql.raw("...")` text is SQL the template visitor never sees.
            const callee = isAstNode(node)
              ? unwrapExpression(node.callee)
              : null;
            if (
              !isAstNode(node) ||
              !isAstNode(callee) ||
              callee.type !== "MemberExpression" ||
              getPropertyName(callee.property) !== "raw" ||
              !Array.isArray(node.arguments)
            ) {
              return;
            }
            const argument = unwrapExpression(node.arguments.at(0));
            const text =
              isAstNode(argument) &&
              argument.type === "TemplateLiteral" &&
              Array.isArray(argument.quasis)
                ? argument.quasis.map((part) => quasiText(part) ?? "").join(" ")
                : staticStringValue(argument);
            if (text !== null && /\bcase_law_decisions\b/u.test(text)) {
              context.report({ node, messageId: "literalTable" });
            }
          },
          Identifier(node) {
            if (!isAstNode(node) || !isTable(node)) {
              return;
            }
            const parent = node.parent;
            if (!isAstNode(parent)) {
              return;
            }
            if (!readsRows(node, parent)) {
              return;
            }
            context.report({ node, messageId: "unnamedRole" });
          },
        };
      },
    },
  },
} satisfies Plugin;
