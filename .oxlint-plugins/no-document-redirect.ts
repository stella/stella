// No redirect that asks for a new document.
//
// The router settles such a navigation as soon as it asked the browser for the
// next document, while the route it came from stays pending. React then retries
// the route again and again until the next document arrives. An address that
// differs from the one on screen only by its fragment loads no document at all.
//
// Flagged:
// - `reloadDocument: true` in any object but the options of a `navigate(...)`
//   call, so options kept in a variable, spread, or returned by a helper count;
// - a `redirect(...)` or `router.redirect(...)` call, under any import name,
//   whose options set `reloadDocument` to anything but `false`;
// - such a call with an `href` that names a scheme or a host, which the router
//   turns into `reloadDocument` itself, or a template that begins with a value.
// Options are followed through this file's constants.
// Allowed: `await openDocument(href)`, which settles only when the person
// stays; a redirect inside the document.
import type { Context, Plugin, Ranged } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import {
  filenameForContext,
  getPropertyName,
  isAstNode,
  isIdentifierReference,
  memberPropertyName,
  resolveVariable,
  stableInitializer,
  staticStringValue,
  unwrapExpression,
} from "./utils.ts";
import type { AstNode } from "./utils.ts";

const RELOAD = "reloadDocument";
// The browser drops white space in front of an address.
const OTHER_SITE = /^\s*(?:[a-z][\d+.a-z-]*:|[/\\]{2})/iu;

/** The name a function goes by where it is defined, whatever its import. */
const calledName = (context: Context, callee: unknown): string | null => {
  const node = unwrapExpression(callee);
  if (node === null) {
    return null;
  }
  if (node.type === "MemberExpression") {
    return memberPropertyName(node);
  }
  if (!isIdentifierReference(node)) {
    return null;
  }
  const definition = resolveVariable(context, node)?.defs.at(0)?.node;
  return definition?.type === "ImportSpecifier"
    ? getPropertyName(definition.imported)
    : node.name;
};

/** What a value is, through constants of the file. */
const valueOf = (context: Context, value: unknown): AstNode | null => {
  const seen = new Set<AstNode>();
  let node = unwrapExpression(value);
  while (node !== null && isIdentifierReference(node) && !seen.has(node)) {
    seen.add(node);
    const variable = resolveVariable(context, node);
    const initial = variable === null ? null : stableInitializer(variable);
    if (initial === null) {
      return node;
    }
    node = unwrapExpression(initial);
  }
  return node;
};

type Option = { name: string; property: AstNode; value: unknown };

/** The options an object sets, those it spreads included. */
const optionsOf = (
  context: Context,
  value: unknown,
  seen = new Set<AstNode>(),
): Option[] => {
  const node = valueOf(context, value);
  if (
    node?.type !== "ObjectExpression" ||
    !Array.isArray(node.properties) ||
    seen.has(node)
  ) {
    return [];
  }
  seen.add(node);
  return node.properties.filter(isAstNode).flatMap((property) => {
    if (property.type === "SpreadElement") {
      return optionsOf(context, property.argument, seen);
    }
    const name = getPropertyName(property.key);
    return name === null ? [] : [{ name, property, value: property.value }];
  });
};

const isLiteral = (node: AstNode | null, value: boolean) =>
  node?.type === "Literal" && node.value === value;

const leavesSite = (node: AstNode | null): boolean => {
  const start =
    node?.type === "TemplateLiteral" && Array.isArray(node.quasis)
      ? staticStringValue({
          ...node,
          expressions: [],
          quasis: node.quasis.slice(0, 1),
        })
      : staticStringValue(node);
  // A template that begins with a value can begin with a site.
  return (
    start !== null &&
    (OTHER_SITE.test(start) ||
      (start.trim() === "" && node?.type === "TemplateLiteral"))
  );
};

export default {
  meta: { name: "no-document-redirect" },
  rules: {
    "no-document-redirect": {
      meta: {
        type: "problem",
        messages: {
          documentRedirect:
            "The page renders again and again until the next document arrives. Await `openDocument(href)` from `@/lib/account/document-load` instead.",
        },
        schema: [],
      },
      createOnce(context) {
        let reported = new Set<number>();
        const report = (node: Ranged) => {
          const start = node.range[0];
          if (
            !reported.has(start) &&
            guardEnforcesLine({
              guard: "no-document-redirect",
              file: filenameForContext(context),
              line: context.sourceCode.getLocFromIndex(start).line,
            })
          ) {
            reported.add(start);
            context.report({ node, messageId: "documentRedirect" });
          }
        };
        return {
          before() {
            reported = new Set();
          },
          Property(node) {
            if (
              node.parent.type !== "ObjectExpression" ||
              getPropertyName(node.key) !== RELOAD ||
              !isLiteral(valueOf(context, node.value), true)
            ) {
              return;
            }
            const call: unknown = node.parent.parent;
            if (
              !isAstNode(call) ||
              call.type !== "CallExpression" ||
              calledName(context, call.callee) !== "navigate"
            ) {
              report(node);
            }
          },
          CallExpression(node) {
            if (calledName(context, node.callee) !== "redirect") {
              return;
            }
            for (const { name, property, value } of optionsOf(
              context,
              node.arguments.at(0),
            )) {
              const set = valueOf(context, value);
              if (
                (name === RELOAD && !isLiteral(set, false)) ||
                (name === "href" && leavesSite(set))
              ) {
                report(property);
              }
            }
          },
        };
      },
    },
  },
} satisfies Plugin;
