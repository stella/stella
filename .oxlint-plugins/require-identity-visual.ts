// Comboboxes can erase all type information into item.label. Require a shared
// visual even in that case. Outside comboboxes check direct JSX names such as
// {file.name} and {approval.user.name}, looking only within the containing row.
import type { Plugin } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import { filenameForContext, isAstNode, isFileIn, jsxName } from "./utils.ts";

const ACCOUNT_OWNERS = new Set(["user", "member", "actor", "assignee"]);
const ENTITY_OWNERS = new Set(["file", "folder", "entity", "document", "doc"]);

const PEOPLE = new Set([
  "UserIdentity",
  "UserIdentityAvatar",
  "PersonMentionLabel",
]);
const ENTITIES = new Set([
  "DocumentThumbnail",
  "EntityOptionLabel",
  "EntityIcon",
  "EntityKindIcon",
  "DocumentIcon",
  "FileGlyph",
]);
const OPTIONS = new Set([
  ...PEOPLE,
  ...ENTITIES,
  "MatterOptionLabel",
  "ContactOptionLabel",
]);

// These controls choose scalar values, commands or other non-account records.
// They still get the direct file and user name check.
const NON_IDENTITY_OPTIONS = [
  "/ai-config-role-model-picker.tsx",
  "/billing/matter-combobox.tsx",
  "/contact-picker.tsx",
  "/anonymization-facet.tsx",
  "/language-combobox.tsx",
  "/infosoud-section.tsx",
  "/position-editor.tsx",
  "/library-work-choice.tsx",
  "/time-zone-picker.tsx",
  "/person-details-fields.tsx",
  "/profile-language-picker.tsx",
  "/ai-config-decision-model.tsx",
  "/anonymization-deny-list-card.tsx",
  "/ui-playground.tsx",
  "/template-wizard.tsx",
  "/skill-build-fields.tsx",
];

const draws = (node: unknown, tags: ReadonlySet<string>): boolean => {
  if (!isAstNode(node)) {
    return false;
  }
  if (
    node.type === "JSXElement" &&
    isAstNode(node.openingElement) &&
    tags.has(jsxName(node.openingElement.name) ?? "")
  ) {
    return true;
  }
  if (node.type === "JSXExpressionContainer") {
    return draws(node.expression, tags);
  }
  if (node.type === "ConditionalExpression") {
    return draws(node.consequent, tags) || draws(node.alternate, tags);
  }
  if (node.type === "LogicalExpression") {
    return draws(node.right, tags);
  }
  return (
    Array.isArray(node.children) &&
    node.children.some((child) => draws(child, tags))
  );
};

const ownerName = (node: unknown): string | null => {
  if (!isAstNode(node)) {
    return null;
  }
  if (node.type === "MemberExpression") {
    return ownerName(node.property);
  }
  return node.type === "Identifier" && typeof node.name === "string"
    ? node.name
    : null;
};

export default {
  meta: { name: "require-identity-visual" },
  rules: {
    "require-identity-visual": {
      meta: {
        type: "problem",
        messages: {
          option:
            "Use EntityOptionLabel for files and folders or UserIdentity for people. Register non-identity choices by name.",
          person:
            "Pair the account name with UserIdentity or PersonMentionLabel.",
          entity:
            "Pair the file or folder name with EntityOptionLabel, EntityKindIcon or DocumentIcon.",
        },
      },
      createOnce(context) {
        let plainOptions = false;
        const enforced = (range: readonly number[]) => {
          const file = filenameForContext(context);
          const start = context.sourceCode.getLocFromIndex(range[0] ?? 0).line;
          const end = context.sourceCode.getLocFromIndex(range[1] ?? 0).line;
          for (let line = start; line <= end; line += 1) {
            if (
              guardEnforcesLine({
                guard: "require-identity-visual",
                file,
                line,
              })
            ) {
              return true;
            }
          }
          return false;
        };
        return {
          before() {
            plainOptions = isFileIn(context, NON_IDENTITY_OPTIONS);
            return filenameForContext(context).endsWith(".tsx");
          },
          JSXElement(node) {
            if (
              plainOptions ||
              jsxName(node.openingElement.name) !== "ComboboxItem"
            ) {
              return;
            }
            // The unassigned choice is the only member option without an account.
            if (
              isFileIn(context, ["/member-combobox.tsx"]) &&
              node.openingElement.attributes.some(
                (attr) =>
                  attr.type === "JSXAttribute" &&
                  jsxName(attr.name) === "data-unassigned",
              )
            ) {
              return;
            }
            if (!draws(node, OPTIONS) && enforced(node.range)) {
              context.report({
                node: node.openingElement,
                messageId: "option",
              });
            }
          },
          JSXExpressionContainer(node) {
            if (node.parent.type === "JSXAttribute") {
              return;
            }
            const value = node.expression;
            if (value.type !== "MemberExpression" || value.computed) {
              return;
            }
            const key = ownerName(value.property);
            if (key !== "name" && key !== "fileName" && key !== "createdBy") {
              return;
            }
            const owner = ownerName(value.object);
            const person =
              key === "createdBy" || ACCOUNT_OWNERS.has(owner ?? "");
            if (
              !person &&
              key !== "fileName" &&
              !ENTITY_OWNERS.has(owner ?? "")
            ) {
              return;
            }
            // A registry member denotes a company officer, not a Stella account.
            // Reading sources here are table column names, never file names.
            if (
              owner === "file" &&
              isFileIn(context, ["/properties/composer-primitives.tsx"])
            ) {
              return;
            }
            if (
              owner === "member" &&
              isFileIn(context, ["/company-registry-preview.tsx"])
            ) {
              return;
            }
            let row: unknown = node.parent;
            // Fragments and conditional expressions do not create layout boundaries.
            let depth = 0;
            while (depth < 6 && isAstNode(row)) {
              if (
                (row.type === "JSXElement" || row.type === "JSXFragment") &&
                draws(row, person ? PEOPLE : ENTITIES)
              ) {
                return;
              }
              if (row.type === "JSXElement") {
                if (
                  isAstNode(row.openingElement) &&
                  jsxName(row.openingElement.name) === "ComboboxItem"
                ) {
                  break;
                }
                depth += 1;
              }
              row = row.parent;
            }
            if (enforced(node.range)) {
              context.report({ node, messageId: person ? "person" : "entity" });
            }
          },
        };
      },
    },
  },
} satisfies Plugin;
