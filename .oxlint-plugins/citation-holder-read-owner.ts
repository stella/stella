// Proves a local owner boundary, not SQL data flow: in the citation library
// modules every read of `case_law_decisions` names its role by its alias. A
// role alias holds only with the join that binds it to its role, and any
// other alias is a candidate holder, which applies `resolvableHolderSql` to
// it, never negated, in the same SQL template. A decision its publisher
// removed keeps its row, key, ECLI, court and date, so a candidate read
// without the owner would let it answer citations again.
import { eslintCompatPlugin } from "@oxlint/plugins";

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

/**
 * Aliases that read a decision in a role other than a candidate holder, each
 * with the join that binds it to that role, which the same template must
 * state. Every other alias is a candidate. A citing decision may also be
 * bound to the interpolated `citingDecisionId`.
 */
const ROLE_BINDINGS: ReadonlyMap<string, RegExp> = new Map([
  // The decision whose text cites.
  [
    "citing",
    /\bciting\.id\s*=\s*(?:[A-Za-z_][A-Za-z0-9_]*\.citing_decision_id\b|@@(\d+)@@)/gu,
  ],
  // The decision an arrival came from, read for its own source.
  [
    "arriving_decision",
    /\barriving_decision\.id\s*=\s*arriving\.decision_id\b/gu,
  ],
  // A citation's current target, reopened whatever its state.
  [
    "linked",
    /\blinked\.id\s*=\s*[A-Za-z_][A-Za-z0-9_]*\.cited_decision_id\b/gu,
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

const quasiText = (quasi: unknown): string | null =>
  isAstNode(quasi) &&
  typeof quasi.value === "object" &&
  quasi.value !== null &&
  "raw" in quasi.value &&
  typeof quasi.value.raw === "string"
    ? quasi.value.raw
    : null;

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

export default eslintCompatPlugin({
  meta: { name: RULE_NAME },
  rules: {
    [RULE_NAME]: {
      meta: {
        type: "problem",
        schema: [],
        messages: {
          literalTable:
            "Interpolate the schema table (`caseLawDecisions`) instead of naming case_law_decisions in SQL text here, so the read is held to its role.",
          negatedOwner:
            "`resolvableHolderSql` is a filter on a candidate holder; negating it reads the decisions that may never answer a citation.",
          missingOwner:
            "A candidate holder read of case_law_decisions applies `resolvableHolderSql(<its alias>)` from apps/api/src/lib/case-law/citation-resolution.ts in the same SQL template: a decision its publisher removed keeps its row and must never answer a citation. A read in another role uses its role alias (citing, arriving_decision, linked) and the join that binds it.",
          unnamedRole:
            "Read case_law_decisions here only in a SQL template, with the table followed by an alias that names its role: a candidate holder alias with `resolvableHolderSql(<alias>)`, or a role alias (citing, arriving_decision, linked) with the join that binds it.",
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
          const name = /^\s+(?:AS\s+)?([A-Za-z_][A-Za-z0-9_]*)\b/iu.exec(
            after,
          )?.[1];
          return name === undefined || SQL_KEYWORDS.has(name.toLowerCase())
            ? null
            : { kind: "literal", name };
        };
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
            const text = texts
              .map((part, index) =>
                index < expressions.length
                  ? `${part}@@${String(index)}@@`
                  : part,
              )
              .join("");
            if (/\bcase_law_decisions\b/u.test(text)) {
              context.report({ node, messageId: "literalTable" });
            }
            for (const [index, expression] of expressions.entries()) {
              if (
                isOwnerCall(expression) &&
                isAstNode(expression) &&
                /\bNOT\s*\(?$/iu.test((texts.at(index) ?? "").trimEnd())
              ) {
                context.report({ node: expression, messageId: "negatedOwner" });
              }
            }
            /** Whether the template binds `alias` to its role. */
            const bound = (alias: string): boolean => {
              const binding = ROLE_BINDINGS.get(alias);
              if (binding === undefined) {
                return false;
              }
              return [...text.matchAll(binding)].some((match) => {
                const marker = match[1];
                if (marker === undefined) {
                  return true;
                }
                return isIdentifier(
                  unwrapExpression(expressions.at(Number(marker))),
                  CITING_DECISION_ID,
                );
              });
            };
            const owned = ownerAliases(expressions);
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
});
