// Lists the faults to plant in one source file.
//
// Each mutant is one small change that keeps the module loadable and changes
// what it does: a boundary moves by one, a condition is always taken, a
// granted action disappears. Code whose exact form no test should pin is left
// alone (types, imports, error text, logging); a surviving mutant there says
// nothing about the tests.
import {
  isTypeSyntax,
  type Node,
  parseSource,
  walk,
} from "@stll/scripts/src/syntax-tree";

export type Mutant = {
  /** Absolute path of the mutated module. */
  readonly file: string;
  readonly start: number;
  readonly end: number;
  readonly line: number;
  readonly operator: string;
  readonly original: string;
  readonly replacement: string;
};

const BINARY_SWAPS: Readonly<Partial<Record<string, string>>> = {
  "<": "<=",
  "<=": "<",
  ">": ">=",
  ">=": ">",
  "===": "!==",
  "!==": "===",
  "+": "-",
  "-": "+",
  "*": "/",
  "/": "*",
  "%": "*",
};

const LOGICAL_SWAPS: Readonly<Partial<Record<string, string>>> = {
  "&&": "||",
  "||": "&&",
  "??": "&&",
};

/** Calls whose arguments describe a failure or a log line. */
const DIAGNOSTIC_CALLEE = /^(?:panic|console|logger|log)$|Error$/u;

const calleeName = (node: Node): string | undefined => {
  if (node.type === "Identifier") {
    return node.name;
  }
  return node.type === "MemberExpression" ? calleeName(node.object) : undefined;
};

const isDiagnostic = (node: Node): boolean =>
  (node.type === "CallExpression" || node.type === "NewExpression") &&
  DIAGNOSTIC_CALLEE.test(calleeName(node.callee) ?? "");

type Edit = Pick<Mutant, "start" | "end" | "operator" | "replacement">;

/** Removes one list item with the comma that separates it. */
const withoutItem = (
  items: readonly (Node | null)[],
  index: number,
  operator: string,
  text: string,
): Edit[] => {
  const item = items[index];
  if (!item) {
    return [];
  }
  const next = items[index + 1];
  const previous = items[index - 1];
  if (next) {
    return [{ start: item.start, end: next.start, operator, replacement: "" }];
  }
  if (previous) {
    return [{ start: previous.end, end: item.end, operator, replacement: "" }];
  }
  // The only item takes its trailing comma along: `[,]` and `{,}` are not it.
  const trailing = /^\s*,/u.exec(text.slice(item.end))?.[0] ?? "";
  return [
    {
      start: item.start,
      end: item.end + trailing.length,
      operator,
      replacement: "",
    },
  ];
};

const editsFor = (node: Node, text: string): Edit[] => {
  const source = (part: Node) => text.slice(part.start, part.end);
  const replace = (
    part: Node,
    operator: string,
    replacement: string,
  ): Edit => ({ start: part.start, end: part.end, operator, replacement });

  if (node.type === "BinaryExpression" || node.type === "LogicalExpression") {
    const swapped =
      node.type === "BinaryExpression"
        ? BINARY_SWAPS[node.operator]
        : LOGICAL_SWAPS[node.operator];
    return swapped === undefined
      ? []
      : [
          replace(
            node,
            `${node.operator} to ${swapped}`,
            `((${source(node.left)}) ${swapped} (${source(node.right)}))`,
          ),
        ];
  }
  if (node.type === "UnaryExpression") {
    return node.operator === "!"
      ? [replace(node, "drop !", `(${source(node.argument)})`)]
      : [];
  }
  if (node.type === "IfStatement") {
    return [
      replace(node.test, "condition always true", "true"),
      replace(node.test, "condition always false", "false"),
    ];
  }
  if (node.type === "ConditionalExpression") {
    return [
      replace(node, "always first branch", `(${source(node.consequent)})`),
      replace(node, "always second branch", `(${source(node.alternate)})`),
    ];
  }
  if (node.type === "Literal") {
    if (typeof node.value === "boolean") {
      return [replace(node, "flip boolean", String(!node.value))];
    }
    if (typeof node.value === "number") {
      return [replace(node, "number plus 1", `(${source(node)} + 1)`)];
    }
    return typeof node.value === "bigint"
      ? [replace(node, "bigint plus 1", `(${source(node)} + 1n)`)]
      : [];
  }
  if (node.type === "ArrayExpression") {
    return node.elements.flatMap((_, index) =>
      withoutItem(node.elements, index, "drop list item", text),
    );
  }
  if (node.type === "ObjectExpression") {
    return node.properties.flatMap((property, index) =>
      property.type === "SpreadElement"
        ? withoutItem(node.properties, index, "drop spread", text)
        : [],
    );
  }
  if (node.type === "ExpressionStatement") {
    return node.expression.type === "CallExpression" ||
      node.expression.type === "AwaitExpression"
      ? [replace(node, "drop statement", ";")]
      : [];
  }
  return [];
};

/** A numeric object key or a computed import path is not a value to change. */
const isPropertyKey = (node: Node, parent: Node | undefined): boolean =>
  (parent?.type === "Property" ||
    parent?.type === "TSPropertySignature" ||
    parent?.type === "PropertyDefinition" ||
    parent?.type === "MethodDefinition") &&
  parent.key === node;

export const mutantsOf = (file: string, text: string): Mutant[] => {
  const { program, locate } = parseSource(file, text);
  // Two operators can come to the same change, as on `if (true)`.
  const mutants = new Map<string, Mutant>();
  walk(program, (node, ancestors) => {
    const parent = ancestors.at(-1);
    if (
      node.type === "ImportDeclaration" ||
      isTypeSyntax(node, parent) ||
      isDiagnostic(node)
    ) {
      return "skip-children";
    }
    if (isPropertyKey(node, parent)) {
      return undefined;
    }
    for (const edit of editsFor(node, text)) {
      const original = text.slice(edit.start, edit.end);
      const change = `${String(edit.start)}:${String(edit.end)}:${edit.replacement}`;
      if (original !== edit.replacement && !mutants.has(change)) {
        mutants.set(change, {
          ...edit,
          file,
          line: locate(edit.start).line,
          original,
        });
      }
    }
    return undefined;
  });
  return [...mutants.values()];
};

export const applyMutant = (
  text: string,
  { start, end, replacement }: Pick<Mutant, "start" | "end" | "replacement">,
): string => text.slice(0, start) + replacement + text.slice(end);
