// Scope the rule to decision surfaces. A pair of buttons in an arbitrary
// flex container might be a toolbar, a list row or navigation.
import type { Plugin } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import {
  elementName,
  filenameForContext,
  getImportedName,
  getImportLocalName,
  isAstNode,
  staticStringValue,
  unwrapExpression,
} from "./utils.ts";
import type { AstNode } from "./utils.ts";

const RULE_NAME = "decision-bar-owns-choices";
const surfaces = new Set([
  "DialogFooter",
  "AlertDialogFooter",
  "SheetFooter",
  "PopoverPopup",
  "PopoverContent",
  "Notice",
  "SessionNotice",
  "ReviewPanel",
  "ReviewPanelFooter",
  "DecisionNotice",
]);
const actions = new Set([
  "Button",
  "DialogClose",
  "AlertDialogClose",
  "SheetClose",
  "button",
]);
const excluded =
  /(?:Menu|Toolbar|EditorTools|SettingsRow|ListItem|ListRow|Navigation|DecisionBar)/u;
const rows = new Set(["div", "footer", "section", "View"]);

const ANSWER_CARD = /(?:Approval\w*|Answers|Card|CardActions|Prompt|Strip)$/u;
const ANSWER_CARD_SURFACE = "answer card";

type Condition = {
  key: string;
  positive: boolean;
  literal?: { value: unknown };
};
type Choice = { when: Condition[]; element: AstNode };

const incompatible = (a: Condition, b: Condition): boolean => {
  if (a.key !== b.key) {
    return false;
  }
  if (a.literal && b.literal) {
    return a.literal.value === b.literal.value
      ? a.positive !== b.positive
      : a.positive && b.positive;
  }
  if (a.literal) {
    return a.positive && Boolean(a.literal.value) !== b.positive;
  }
  if (b.literal) {
    return b.positive && Boolean(b.literal.value) !== a.positive;
  }
  return a.positive !== b.positive;
};

const condition = (
  raw: unknown,
  positive: boolean,
  text: (node: AstNode) => string,
): Condition | null => {
  const node = unwrapExpression(raw);
  if (!node) {
    return null;
  }
  if (node.type === "UnaryExpression" && node.operator === "!") {
    return condition(node.argument, !positive, text);
  }
  if (
    node.type === "BinaryExpression" &&
    (node.operator === "===" || node.operator === "!==") &&
    isAstNode(node.left) &&
    isAstNode(node.right) &&
    (node.right.type === "Literal" || node.left.type === "Literal")
  ) {
    const flipped = node.left.type === "Literal";
    return {
      key: text(flipped ? node.right : node.left),
      literal: { value: flipped ? node.left.value : node.right.value },
      positive: node.operator === "===" ? positive : !positive,
    };
  }
  return { key: text(node), positive };
};

const attribute = (element: AstNode, key: string) => {
  const opening = element.openingElement;
  if (!isAstNode(opening) || !Array.isArray(opening.attributes)) {
    return null;
  }
  for (const attr of opening.attributes) {
    if (
      isAstNode(attr) &&
      isAstNode(attr.name) &&
      attr.name.name === key &&
      isAstNode(attr.value)
    ) {
      return staticStringValue(
        attr.value.type === "JSXExpressionContainer"
          ? attr.value.expression
          : attr.value,
      );
    }
  }
  return null;
};

const outsideDecision = (element: AstNode) => {
  const role = attribute(element, "role");
  return (
    role === "menu" ||
    role === "toolbar" ||
    role === "navigation" ||
    attribute(element, "data-slot") === "date-picker-popup"
  );
};

/** Whether a button is drawn as the main one, at least in one state. */
const isMainButton = (element: AstNode): boolean => {
  const opening = element.openingElement;
  if (!isAstNode(opening) || !Array.isArray(opening.attributes)) {
    return false;
  }
  const variant: unknown = opening.attributes.find(
    (attr: unknown) =>
      isAstNode(attr) && isAstNode(attr.name) && attr.name.name === "variant",
  );
  if (!isAstNode(variant) || !isAstNode(variant.value)) {
    return true;
  }
  const value = unwrapExpression(
    variant.value.type === "JSXExpressionContainer"
      ? variant.value.expression
      : variant.value,
  );
  const states =
    value?.type === "ConditionalExpression"
      ? [value.consequent, value.alternate]
      : [value];
  return states.some((state) => staticStringValue(state) === "default");
};

// A card also holds header tools and page turns. It asks for an answer where
// a main button stands beside a quieter one.
const hasMainChoice = (choices: Choice[]) =>
  choices.some(({ element }) => isMainButton(element)) &&
  !choices.every(({ element }) => isMainButton(element));

// A popover can contain a field stepper or a column of menu commands.
// Keep ordinary action groups and nested confirmation footers in scope.
const popoverControls = (row: AstNode, choices: Choice[]) => {
  if (
    !choices.every(({ element }) => attribute(element, "variant") === "ghost")
  ) {
    return false;
  }
  const hasClass = (element: AstNode, token: string) =>
    attribute(element, "className")?.split(/\s+/u).includes(token);
  if (
    hasClass(row, "flex-col") &&
    choices.every(
      ({ element }) =>
        hasClass(element, "w-full") && hasClass(element, "justify-start"),
    )
  ) {
    return true;
  }
  const icons = choices.filter(({ element }) =>
    attribute(element, "size")?.startsWith("icon"),
  );
  if (
    icons.length !== 2 ||
    choices.length > 3 ||
    !Array.isArray(row.children)
  ) {
    return false;
  }
  const [first, last] = icons;
  return (
    first !== undefined &&
    last !== undefined &&
    row.children.some(
      (child: unknown) =>
        isAstNode(child) &&
        elementName(child) === "span" &&
        child.range[0] >= first.element.range[1] &&
        child.range[1] <= last.element.range[0],
    )
  );
};

export default {
  meta: { name: RULE_NAME },
  rules: {
    [RULE_NAME]: {
      meta: {
        type: "problem",
        schema: [],
        messages: {
          useBar:
            "Put these choices in DecisionBar from @stll/ui/decision-bar. Pass the primary control as main, the other controls in others and a separate destructive action as destructive.",
        },
      },
      createOnce(context) {
        const names = new Map<string, string>();
        const name = (node: unknown) => {
          const local = elementName(node) ?? "";
          return names.get(local) ?? local;
        };
        const text = (node: AstNode) =>
          context.sourceCode.text.slice(node.range[0], node.range[1]);
        const surfaceOf = (element: AstNode) => {
          let current: unknown = element;
          let inCallback = false;
          while (isAstNode(current)) {
            if (current.type === "JSXElement") {
              const tag = name(current);
              if (excluded.test(tag) || actions.has(tag)) {
                return false;
              }
              if (outsideDecision(current)) {
                return false;
              }
              if (surfaces.has(tag) && !inCallback) {
                return tag;
              }
            }
            if (
              current.type === "ArrowFunctionExpression" ||
              current.type === "FunctionDeclaration" ||
              current.type === "FunctionExpression"
            ) {
              const owner =
                current.type === "ArrowFunctionExpression"
                  ? current.parent
                  : current;
              if (!isAstNode(owner) || !isAstNode(owner.id)) {
                // A callback, such as a list's, belongs to its component. The
                // rows it draws in a popup pick an entry; they answer nothing.
                inCallback = true;
                current = current.parent;
                continue;
              }
              const component = text(owner.id);
              if (ANSWER_CARD.test(component)) {
                return ANSWER_CARD_SURFACE;
              }
              return /(?:Notice|ReviewPanel|ReviewActions|ReviewPanelFooter)$/u.test(
                component,
              );
            }
            current = current.parent;
          }
          return false;
        };
        const collect = (
          raw: unknown,
          when: Condition[],
          out: Choice[],
        ): void => {
          const node = unwrapExpression(raw);
          if (!node) {
            return;
          }
          const branch = (child: unknown, test: unknown, positive: boolean) => {
            const extra = condition(test, positive, text);
            if (
              extra === null ||
              !when.some((old) => incompatible(old, extra))
            ) {
              collect(child, extra ? [...when, extra] : when, out);
            }
          };
          if (node.type === "JSXExpressionContainer") {
            collect(node.expression, when, out);
          } else if (node.type === "ConditionalExpression") {
            branch(node.consequent, node.test, true);
            branch(node.alternate, node.test, false);
          } else if (
            node.type === "LogicalExpression" &&
            node.operator === "&&"
          ) {
            branch(node.right, node.left, true);
          } else if (node.type === "JSXFragment" || name(node) === "Fragment") {
            if (Array.isArray(node.children)) {
              for (const child of node.children) {
                collect(child, when, out);
              }
            }
          } else if (actions.has(name(node))) {
            out.push({ when, element: node });
          }
        };
        return {
          Program() {
            names.clear();
          },
          ImportDeclaration(node) {
            for (const spec of node.specifiers) {
              const local = getImportLocalName(spec);
              const original = getImportedName(spec);
              if (local && original) {
                names.set(local, original);
              }
            }
          },
          VariableDeclarator(node) {
            if (
              node.id.type === "Identifier" &&
              node.init?.type === "Identifier"
            ) {
              names.set(
                node.id.name,
                names.get(node.init.name) ?? node.init.name,
              );
            }
          },
          JSXElement(node) {
            if (!isAstNode(node)) {
              return;
            }
            const tag = name(node);
            if (
              (!rows.has(tag) && !surfaces.has(tag)) ||
              !Array.isArray(node.children)
            ) {
              return;
            }
            const surface = surfaceOf(node);
            if (!surface) {
              return;
            }
            const choices: Choice[] = [];
            for (const child of node.children) {
              collect(child, [], choices);
            }
            if (
              !choices.some((a, i) =>
                choices
                  .slice(i + 1)
                  .some(
                    (b) =>
                      !a.when.some((left) =>
                        b.when.some((right) => incompatible(left, right)),
                      ),
                  ),
              )
            ) {
              return;
            }
            if (
              (surface === "PopoverPopup" || surface === "PopoverContent") &&
              popoverControls(node, choices)
            ) {
              return;
            }
            if (surface === ANSWER_CARD_SURFACE && !hasMainChoice(choices)) {
              return;
            }
            const file = filenameForContext(context);
            const start = context.sourceCode.getLocFromIndex(
              node.range[0],
            ).line;
            const end = context.sourceCode.getLocFromIndex(node.range[1]).line;
            for (let line = start; line <= end; line += 1) {
              if (guardEnforcesLine({ guard: RULE_NAME, file, line })) {
                context.report({
                  node: node.openingElement,
                  messageId: "useBar",
                });
                return;
              }
            }
          },
        };
      },
    },
  },
} satisfies Plugin;
