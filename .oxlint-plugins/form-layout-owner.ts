// `Form` and `Field` from `@stll/ui` own how their children are laid out: a
// form's stack, line or sections and the space between them, a field's
// caption over (or beside) its control. A layout class passed through
// `className` overrides the primitive, so every screen grows its own spacing
// and alignment and the next screen copies one of them.
//
// Flagged:
//   <Form className="flex flex-col gap-6" />           -> density / layout
//   <Form className="contents" />                      -> layout="sections"
//   <Field className="flex-row items-center gap-2" />  -> layout="inline"
//   <Form className="[&_input]:w-full" />              -> sizes a child
//   <Form className={rowClass} />, <Form {...props} /> -> unreadable
// Allowed:
//   <Form className="mt-7 min-h-0 flex-1" layout="sections" />
//   <Field className={cn("min-w-0", wide && "sm:col-span-2")} />
//
// `className` only places the primitive in its parent: margin, size, flex or
// grid item placement, position. The check fails closed: every class string
// a `className` expression can produce must be readable here (literals, the
// `cn()` from `@stll/ui/utils` and its arguments, both branches of a
// condition, object keys), so a variable, any other call, a template
// substitution or a spread is reported rather than trusted. Components and
// `cn` are resolved through scope analysis, so a local that shadows one of
// them is not mistaken for it. The types already keep `render` and `style`
// off both primitives.

import type { Plugin, Ranged } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import { filenameForContext, isAstNode, jsxName } from "./utils.ts";

const RULE_NAME = "form-layout-owner";

const OWNED = {
  Field: "`layout` (stack, inline) and `density` (default, snug)",
  Form: "`layout` (stack, inline, sections) and `density` (default, snug, compact)",
} as const;

type Owned = keyof typeof OWNED;

/** The modules that export each owned primitive, the package root included. */
const OWNER_MODULES: Readonly<Record<string, readonly Owned[]>> = {
  "@stll/ui": ["Field", "Form"],
  "@stll/ui/components/field": ["Field"],
  "@stll/ui/components/form": ["Form"],
  "@stll/ui/field": ["Field"],
  "@stll/ui/form": ["Form"],
};

const isOwned = (name: string): name is Owned => Object.hasOwn(OWNED, name);

/** The class composer the rule can read, by the modules that export it. */
const COMPOSER = "cn";
const COMPOSER_MODULES: ReadonlySet<string> = new Set([
  "@stll/ui/utils",
  "@stll/ui/lib/utils",
]);

/**
 * Utilities that place the primitive's own box in its parent. Everything
 * else (display, direction, wrapping, alignment of the children, gaps,
 * padding, borders, colour, type) lays out or styles what is inside it.
 */
const PLACEMENT_ALTERNATIVES = [
  // position and stacking
  "static|fixed|absolute|relative|sticky",
  "(?:inset|inset-x|inset-y|start|end|top|right|bottom|left)-.+",
  "z-.+",
  // size, physical and logical (`inline-32`; `inline-flex` is display)
  "(?:w|h|size|min-w|min-h|max-w|max-h|aspect)-.+",
  "(?:min-|max-)?(?:inline|block)-(?!flex$|grid$|block$|table$).+",
  // margin, physical and logical
  "(?:m|mx|my|ms|me|mt|mr|mb|ml|mbs|mbe)-.+",
  // how it sits in a flex or grid parent
  "flex-(?:\\d+|auto|initial|none|\\[.+\\])",
  "grow(?:-.+)?|shrink(?:-.+)?|basis-.+|order-.+",
  "(?:col|row)-.+",
  "(?:self|justify-self|place-self)-.+",
  // group and peer markers name this box for its descendants' variants
  "group(?:/.+)?|peer(?:/.+)?",
];

const PLACEMENT_UTILITY = new RegExp(
  `^(?:${PLACEMENT_ALTERNATIVES.map((alternative) => `(?:${alternative})`).join("|")})$`,
  "u",
);

/**
 * A token's variants and its utility, split at the colons outside brackets
 * and parentheses, so an arbitrary value or variant (`w-[length:var(--w)]`,
 * `in-[[data-x]:hover]:`) stays whole.
 */
const splitVariants = (token: string): string[] => {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < token.length; index++) {
    const character = token[index];
    if (character === "[" || character === "(") {
      depth++;
    } else if (character === "]" || character === ")") {
      depth = Math.max(0, depth - 1);
    } else if (character === ":" && depth === 0) {
      parts.push(token.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(token.slice(start));
  return parts;
};

/**
 * A variant that applies the class to other elements than this box: an
 * arbitrary selector (`[&_input]:`, `[&>*]:`) or the child variants (`*:`,
 * `**:`). Conditions on the box itself (`sm:`, `data-[x]:`, `in-[...]:`,
 * `has-[...]:`) keep the class on it.
 */
const targetsOtherElements = (variant: string): boolean =>
  variant.startsWith("[") || variant === "*" || variant === "**";

const placesOwnBox = (token: string): boolean => {
  const parts = splitVariants(token);
  const utility = (parts.pop() ?? "").replace(/^!|!$/gu, "").replace(/^-/u, "");
  return !parts.some(targetsOtherElements) && PLACEMENT_UTILITY.test(utility);
};

// Whitespace alone separates classes: an arbitrary value may hold parentheses
// or quotes. A token with no letter or digit is no class.
export const layoutTokens = (classes: string): string[] =>
  classes
    .split(/\s+/u)
    .filter((token) => /[a-z0-9]/iu.test(token) && !placesOwnBox(token));

type ScopeVariable = {
  defs: { node: unknown; parent: unknown; type: string }[];
};

type Scope = { set: Map<string, ScopeVariable>; upper: Scope | null };

/** An identifier's name, or a string literal's value (an import or object key). */
const keyName = (node: unknown): string | null => {
  if (!isAstNode(node)) {
    return null;
  }
  if (node.type === "Identifier" && typeof node.name === "string") {
    return node.name;
  }
  return node.type === "Literal" && typeof node.value === "string"
    ? node.value
    : null;
};

/** What a binding resolves to: an import of a module's export, or a namespace. */
type ImportTarget =
  | { kind: "named"; source: string; imported: string }
  | { kind: "namespace"; source: string };

const importTarget = (variable: ScopeVariable | null): ImportTarget | null => {
  for (const definition of variable?.defs ?? []) {
    const { node, parent } = definition;
    if (
      definition.type !== "ImportBinding" ||
      !isAstNode(node) ||
      node.importKind === "type" ||
      !isAstNode(parent) ||
      parent.type !== "ImportDeclaration" ||
      parent.importKind === "type" ||
      !isAstNode(parent.source) ||
      typeof parent.source.value !== "string"
    ) {
      continue;
    }
    const source = parent.source.value;
    if (node.type === "ImportNamespaceSpecifier") {
      return { kind: "namespace", source };
    }
    const imported = keyName(node.imported);
    if (node.type === "ImportSpecifier" && imported !== null) {
      return { imported, kind: "named", source };
    }
  }
  return null;
};

/**
 * The identifier a `const` binding aliases (`const Shell = Form`), if any. It
 * is resolved where it is written, not where the alias is used.
 */
const aliasedIdentifier = (variable: ScopeVariable | null): unknown => {
  for (const definition of variable?.defs ?? []) {
    const { node, parent } = definition;
    if (
      definition.type === "Variable" &&
      isAstNode(node) &&
      node.type === "VariableDeclarator" &&
      isAstNode(parent) &&
      parent.kind === "const" &&
      isAstNode(node.init) &&
      node.init.type === "Identifier"
    ) {
      return node.init;
    }
  }
  return null;
};

/**
 * Reads every class string a className expression can produce, or null when
 * some part of it cannot be read statically. `isComposer` says whether a
 * callee is the class composer whose arguments are read.
 */
const classStringReader = (isComposer: (callee: unknown) => boolean) => {
  const readableClassStrings = (node: unknown): string[] | null => {
    if (!isAstNode(node)) {
      return null;
    }
    const all = (parts: readonly unknown[]): string[] | null => {
      const strings: string[] = [];
      for (const part of parts) {
        const read = readableClassStrings(part);
        if (read === null) {
          return null;
        }
        for (const item of read) {
          strings.push(item);
        }
      }
      return strings;
    };
    switch (node.type) {
      case "Literal":
        // `false` and `null` add no class.
        if (typeof node.value === "string") {
          return [node.value];
        }
        return node.value === null || typeof node.value === "boolean"
          ? []
          : null;
      case "Identifier":
        return node.name === "undefined" ? [] : null;
      case "TemplateLiteral": {
        if (
          !Array.isArray(node.expressions) ||
          node.expressions.length > 0 ||
          !Array.isArray(node.quasis)
        ) {
          return null;
        }
        // The cooked text is the class string that renders.
        const cooked = node.quasis.map((quasi: unknown) =>
          isAstNode(quasi) &&
          typeof quasi.value === "object" &&
          quasi.value !== null &&
          "cooked" in quasi.value &&
          typeof quasi.value.cooked === "string"
            ? quasi.value.cooked
            : null,
        );
        return cooked.every((text) => text !== null) ? cooked : null;
      }
      case "JSXExpressionContainer":
        return readableClassStrings(node.expression);
      case "ConditionalExpression":
        return all([node.consequent, node.alternate]);
      // `a && b` renders `b` or nothing a class can come from; `||`
      // and `??` may render either side.
      case "LogicalExpression":
        return node.operator === "&&"
          ? readableClassStrings(node.right)
          : all([node.left, node.right]);
      case "CallExpression":
        return isComposer(node.callee) && Array.isArray(node.arguments)
          ? all(node.arguments)
          : null;
      case "ArrayExpression":
        return Array.isArray(node.elements) ? all(node.elements) : null;
      case "ObjectExpression": {
        if (!Array.isArray(node.properties)) {
          return null;
        }
        const keys: string[] = [];
        for (const property of node.properties) {
          const key =
            isAstNode(property) &&
            property.type === "Property" &&
            property.computed !== true
              ? keyName(property.key)
              : null;
          if (key === null) {
            return null;
          }
          keys.push(key);
        }
        return keys;
      }
      default:
        return null;
    }
  };
  return readableClassStrings;
};

type LineContext = {
  sourceCode: { getLocFromIndex: (index: number) => { line: number } };
};

/** Every line a node spans, so a change inside a multi-line value counts. */
const linesOf = (context: LineContext, node: Ranged): number[] => {
  const [start, end] = node.range;
  const first = context.sourceCode.getLocFromIndex(start).line;
  const last = context.sourceCode.getLocFromIndex(end).line;
  return Array.from({ length: last - first + 1 }, (_, index) => first + index);
};

/** A spread that provably sets no `className`: an object literal without one. */
const spreadSetsNoClassName = (argument: unknown): boolean =>
  isAstNode(argument) &&
  argument.type === "ObjectExpression" &&
  Array.isArray(argument.properties) &&
  argument.properties.every(
    (property: unknown) =>
      isAstNode(property) &&
      property.type === "Property" &&
      property.computed !== true &&
      keyName(property.key) !== "className",
  );

export default {
  meta: { name: RULE_NAME },
  rules: {
    [RULE_NAME]: {
      meta: {
        type: "problem",
        docs: {
          description:
            "Keeps `Form` and `Field` className to placement; their layout props own the rest.",
        },
        messages: {
          layout:
            "`{{name}}` lays out its own children; its className only places " +
            "it (margin, size, flex or grid item placement, position). " +
            "{{tokens}} lay out or style what is inside: use {{props}}, or " +
            "put the look on a child.",
          unreadable:
            "`{{name}}` className must be class strings this lint can read " +
            "(literals, `cn()` from `@stll/ui/utils` with literal arguments " +
            "and conditions): a variable, another call or a template " +
            "substitution may lay out its children. Use {{props}} for layout.",
          spread:
            "A spread on `{{name}}` may carry a className this lint cannot " +
            "read; pass className, and {{props}}, explicitly.",
        },
        schema: [],
      },
      createOnce(context) {
        // The runtime's nodes are untyped (see tsconfig.oxlint-plugins.json).
        const lookup = (node, name: string): ScopeVariable | null => {
          let scope: Scope | null = context.sourceCode.getScope(node);
          while (scope !== null) {
            const variable = scope.set.get(name);
            if (variable !== undefined) {
              return variable;
            }
            scope = scope.upper;
          }
          return null;
        };

        /** The owned primitive a binding resolves to, following `const` aliases. */
        const ownedBinding = (
          node: unknown,
          name: string,
          seen: ReadonlySet<string> = new Set(),
        ): Owned | null => {
          if (seen.has(name)) {
            return null;
          }
          const variable = lookup(node, name);
          const target = importTarget(variable);
          if (target?.kind === "named") {
            const exported = OWNER_MODULES[target.source] ?? [];
            return isOwned(target.imported) &&
              exported.includes(target.imported)
              ? target.imported
              : null;
          }
          const alias = aliasedIdentifier(variable);
          const aliasName = keyName(alias);
          return aliasName === null
            ? null
            : ownedBinding(alias, aliasName, new Set([...seen, name]));
        };

        const ownedElement = (name: unknown): Owned | null => {
          if (!isAstNode(name)) {
            return null;
          }
          if (name.type === "JSXIdentifier" && typeof name.name === "string") {
            return ownedBinding(name, name.name);
          }
          if (
            name.type === "JSXMemberExpression" &&
            isAstNode(name.object) &&
            name.object.type === "JSXIdentifier" &&
            typeof name.object.name === "string"
          ) {
            const target = importTarget(lookup(name, name.object.name));
            const property = jsxName(name.property);
            return target?.kind === "namespace" &&
              property !== null &&
              isOwned(property) &&
              (OWNER_MODULES[target.source] ?? []).includes(property)
              ? property
              : null;
          }
          return null;
        };

        const isComposer = (callee: unknown): boolean => {
          // By binding, not by name: `cn as join` is the composer, a local
          // `cn` is not.
          if (
            !isAstNode(callee) ||
            callee.type !== "Identifier" ||
            typeof callee.name !== "string"
          ) {
            return false;
          }
          const target = importTarget(lookup(callee, callee.name));
          return (
            target?.kind === "named" &&
            target.imported === COMPOSER &&
            COMPOSER_MODULES.has(target.source)
          );
        };

        const readableClassStrings = classStringReader(isComposer);

        const report = (
          target: Ranged,
          messageId: "layout" | "unreadable" | "spread",
          owned: Owned,
          tokens: readonly string[] = [],
        ) => {
          const file = filenameForContext(context);
          if (
            !linesOf(context, target).some((line) =>
              guardEnforcesLine({ guard: RULE_NAME, file, line }),
            )
          ) {
            return;
          }
          context.report({
            node: target,
            messageId,
            data: {
              name: owned,
              props: OWNED[owned],
              tokens: tokens.map((token) => `\`${token}\``).join(", "),
            },
          });
        };

        return {
          JSXOpeningElement(node) {
            const owned = ownedElement(node.name);
            if (owned === null) {
              return;
            }
            for (const attribute of node.attributes) {
              if (attribute.type === "JSXSpreadAttribute") {
                if (!spreadSetsNoClassName(attribute.argument)) {
                  report(attribute, "spread", owned);
                }
                continue;
              }
              if (jsxName(attribute.name) !== "className") {
                continue;
              }
              const strings = readableClassStrings(attribute.value);
              if (strings === null) {
                report(attribute, "unreadable", owned);
                continue;
              }
              const tokens = [...new Set(strings.flatMap(layoutTokens))];
              if (tokens.length > 0) {
                report(attribute, "layout", owned, tokens);
              }
            }
          },
        };
      },
    },
  },
} satisfies Plugin;
