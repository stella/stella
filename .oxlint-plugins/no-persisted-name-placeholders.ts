import { eslintCompatPlugin, type ESTree } from "@oxlint/plugins";

import { isIdentifierReference, resolveVariable } from "./utils.ts";

const NAME_PLACEHOLDER_KEYS = new Set([
  "common.newMatter",
  "styleSets.untitledDocument",
  "templates.untitledTemplate",
  "workspaces.newDocument",
  "workspaces.newFolder",
  "workspaces.views.newView",
]);
const NAME_FIELDS = new Set(["initialName", "name"]);
// These flows generate actual archive path segments or DOCX filenames.
const FILENAME_DEFAULT_OWNERS = new Map([
  ["workspaces.newFolder", /\/(?:add-entity-menu|row-actions)\.tsx$/u],
  ["styleSets.untitledDocument", /\/add-entity-menu\.tsx$/u],
  ["templates.untitledTemplate", /\/member-templates-page\.tsx$/u],
]);
const TASK_KEY = "tasks.untitled";
const OWNER = /(?:^|\/)packages\/ui\/src\/components\/task-name\.shared\.ts$/u;
const RULE_SOURCE =
  /(?:^|\/)\.oxlint-plugins\/no-persisted-name-placeholders\.ts$/u;
// AVT is the same proper name in every locale.
const LOCALIZED_VIEW_LAYOUT_KEY = /^workspaces\.views\.layouts\.(?!avt$)/u;

const literalText = (node: ESTree.Node | undefined) => {
  if (node?.type === "Literal" && typeof node.value === "string") {
    return node.value;
  }
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis.at(0)?.value.cooked;
  }
  return undefined;
};

const identifierText = (node: ESTree.Node) =>
  node.type === "Identifier" || node.type === "JSXIdentifier"
    ? node.name
    : literalText(node);

const isTaskTranslatorFactory = (node: ESTree.Node | null | undefined) =>
  node?.type === "CallExpression" &&
  node.callee.type === "Identifier" &&
  node.callee.name === "useTranslations" &&
  literalText(node.arguments.at(0)) === "tasks";

const isNameValue = (node: ESTree.Node) => {
  let value = node;
  while (value.parent !== null) {
    const parent = value.parent;
    if (parent.type === "Property") {
      return NAME_FIELDS.has(identifierText(parent.key) ?? "");
    }
    if (parent.type === "VariableDeclarator") {
      return NAME_FIELDS.has(identifierText(parent.id) ?? "");
    }
    if (parent.type === "AssignmentExpression") {
      if (value !== parent.right) {
        return false;
      }
      const { left } = parent;
      if (left.type !== "MemberExpression") {
        return NAME_FIELDS.has(identifierText(left) ?? "");
      }
      const field = left.computed
        ? literalText(left.property)
        : identifierText(left.property);
      return NAME_FIELDS.has(field ?? "");
    }
    if (parent.type === "JSXAttribute") {
      return identifierText(parent.name) === "initialName";
    }
    if (
      parent.type === "ArrowFunctionExpression" ||
      parent.type === "FunctionExpression" ||
      parent.type === "FunctionDeclaration"
    ) {
      return false;
    }
    value = parent;
  }
  return false;
};

export default eslintCompatPlugin({
  meta: { name: "no-persisted-name-placeholders" },
  rules: {
    "no-persisted-name-placeholders": {
      meta: {
        type: "problem",
        messages: {
          owner:
            "Resolve unnamed tasks through TaskName or useTaskDisplayName.",
          write:
            "Supply a raw name in this field. Translate the placeholder when rendering it.",
        },
      },
      createOnce(context) {
        const filename = () => context.filename.replaceAll("\\", "/");
        const isOwner = () => OWNER.test(filename());
        const checkTaskKey = (node: ESTree.Node) => {
          if (
            literalText(node) === TASK_KEY &&
            !isOwner() &&
            !RULE_SOURCE.test(filename())
          ) {
            context.report({ node, messageId: "owner" });
          }
        };
        const isTaskTranslator = (callee: ESTree.Node) => {
          const translator =
            callee.type === "MemberExpression" ? callee.object : callee;
          if (isTaskTranslatorFactory(translator)) {
            return true;
          }
          if (!isIdentifierReference(translator)) {
            return false;
          }
          const definition = resolveVariable(context, translator)?.defs.at(
            0,
          )?.node;
          return (
            definition?.type === "VariableDeclarator" &&
            isTaskTranslatorFactory(definition.init)
          );
        };
        return {
          Literal: checkTaskKey,
          TemplateLiteral: checkTaskKey,
          CallExpression(node) {
            const first = node.arguments.at(0);
            const key = literalText(first);
            if (typeof key !== "string") {
              return;
            }
            const isScopedTaskKey =
              key === "untitled" && isTaskTranslator(node.callee);
            if (isScopedTaskKey && !isOwner()) {
              context.report({ node, messageId: "owner" });
            } else if (
              ((key === TASK_KEY && isOwner()) ||
                isScopedTaskKey ||
                NAME_PLACEHOLDER_KEYS.has(key) ||
                LOCALIZED_VIEW_LAYOUT_KEY.test(key)) &&
              FILENAME_DEFAULT_OWNERS.get(key)?.test(filename()) !== true &&
              isNameValue(node)
            ) {
              context.report({ node, messageId: "write" });
            }
          },
        };
      },
    },
  },
});
