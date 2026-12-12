/**
 * Oxlint JS plugin: one owner and one name for MIME type constants.
 *
 * `mime-type-owner/no-local-mime-type` reports a declared constant (module
 * level or local) whose initialiser is a string equal to a value the owner,
 * `packages/api-contract/src/mime-types.ts`, already names:
 *
 *   const PDF = "application/pdf";                      // flagged
 *   const DOCX = "application/vnd.openxmlformats-" +
 *     "officedocument.wordprocessingml.document";        // flagged
 *   const PROBE_CONTENT_TYPE = OCTET_STREAM_MIME_TYPE;  // allowed: owner value
 *   const DRAG_MIME_TYPE = "application/x-stella-card"; // allowed: not an owner value
 *
 * A literal is recognised by the owner's values, not by the `type/subtype`
 * shape: the shape also matches OOXML package part content types
 * (`…main+xml`), OCI manifest types, app-private drag-and-drop formats
 * (`application/x-stella-*`) and vendor JSON envelopes, none of which a shared
 * file type constant serves. A value the owner names has exactly one fix:
 * import its constant. The match is exact, so a deliberately recased or
 * parameterised variant in a parser test is not a copy. Inline literals elsewhere are counted, shrink-only, by
 * the `raw-mime-type-literals` ratchet metric.
 *
 * `mime-type-owner/mime-type-suffix` reports an identifier named `*_MIME`
 * that holds a MIME type (a `type/subtype` string or an alias of another
 * binding), or an import or export renaming a binding to `*_MIME`. MIME type
 * constants are named `*_MIME_TYPE`. Maps such as `EXTENSION_MIME = {…}` are
 * not MIME types and stay out of scope.
 */

import { eslintCompatPlugin, type Ranged } from "@oxlint/plugins";

import * as mimeTypeOwner from "../packages/api-contract/src/mime-types.ts";
import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import {
  filenameForContext,
  getImportedName,
  isAstNode,
  isIdentifier,
  staticStringValue,
  unwrapExpression,
} from "./utils.ts";

const ROLLOUT_ID = "mime-type-owner";
const OWNER_FILE = "packages/api-contract/src/mime-types.ts";
const OWNER_MODULE = "@stll/api-contract/mime-types";
const MIME_SUFFIX = "_MIME";
const MIME_SHAPE =
  /^(?:application|audio|font|image|message|model|multipart|text|video)\/[\w.+-]+$/iu;

// Where the owner names a value: a `*_MIME_TYPE` constant, or an entry of an
// alias list (`TNEF_MIME_ALIASES`). An alias is a different value from its
// canonical constant, so pointing a copy of it at that constant would change
// the value; the copy is pointed at its list instead.
export type OwnerReference = {
  kind: "constant" | "alias-list";
  name: string;
};

// Read from the owner's exports, so the rule can never drift from them.
const ownerReferenceByValue = (): ReadonlyMap<string, OwnerReference> => {
  const references = new Map<string, OwnerReference>();
  for (const [name, value] of Object.entries(mimeTypeOwner)) {
    if (name.endsWith("_MIME_TYPE") && typeof value === "string") {
      references.set(value, { kind: "constant", name });
    }
    if (name.endsWith("_MIME_ALIASES") && Array.isArray(value)) {
      for (const alias of value) {
        if (typeof alias === "string") {
          references.set(alias, { kind: "alias-list", name });
        }
      }
    }
  }
  return references;
};

const OWNER_REFERENCE_BY_VALUE = ownerReferenceByValue();

export const ownerReference = (value: string): OwnerReference | undefined =>
  OWNER_REFERENCE_BY_VALUE.get(value);

// The static text of a string, a zero-expression template, or a `+` chain of
// them (a long type wrapped across lines).
const staticText = (node: unknown): string | null => {
  const expression = unwrapExpression(node);
  if (expression?.type === "BinaryExpression" && expression.operator === "+") {
    const left = staticText(expression.left);
    const right = staticText(expression.right);
    return left === null || right === null ? null : left + right;
  }
  return staticStringValue(expression);
};

type LineContext = {
  sourceCode: { getLocFromIndex: (index: number) => { line: number } };
};

const lineOf = (context: LineContext, node: Ranged): number =>
  context.sourceCode.getLocFromIndex(node.range[0]).line;

const isOwnerFile = (filename: string): boolean =>
  filename === OWNER_FILE || filename.endsWith(`/${OWNER_FILE}`);

export default eslintCompatPlugin({
  meta: { name: "mime-type-owner" },
  rules: {
    "no-local-mime-type": {
      meta: {
        type: "problem",
        docs: {
          description: `Import a MIME type the owner names from ${OWNER_MODULE} instead of declaring a local copy of its value.`,
        },
        messages: {
          localCopy: `\`{{local}}\` copies the value of \`{{owner}}\`; import \`{{owner}}\` from "${OWNER_MODULE}" instead.`,
          localAliasCopy: `\`{{local}}\` copies an entry of \`{{owner}}\`, an alias list, not a canonical type; read the entry from \`{{owner}}\` in "${OWNER_MODULE}" instead of declaring it.`,
        },
      },
      createOnce(context) {
        return {
          VariableDeclarator(node) {
            const filename = filenameForContext(context);
            if (
              !isAstNode(node) ||
              !isIdentifier(node.id) ||
              isOwnerFile(filename)
            ) {
              return;
            }
            const value = staticText(node.init);
            const owner = value === null ? undefined : ownerReference(value);
            if (
              owner === undefined ||
              !guardEnforcesLine({
                guard: ROLLOUT_ID,
                file: filename,
                line: lineOf(context, node),
              })
            ) {
              return;
            }
            context.report({
              node,
              messageId:
                owner.kind === "constant" ? "localCopy" : "localAliasCopy",
              data: { local: node.id.name, owner: owner.name },
            });
          },
        };
      },
    },
    "mime-type-suffix": {
      meta: {
        type: "problem",
        docs: {
          description:
            "Name a MIME type constant `*_MIME_TYPE`, never `*_MIME`.",
        },
        messages: {
          suffix:
            "`{{name}}` holds a MIME type; name it `{{name}}_TYPE`, and import an owner value from " +
            `"${OWNER_MODULE}" rather than aliasing it.`,
        },
      },
      createOnce(context) {
        const report = (node: unknown, name: string): void => {
          if (
            !isAstNode(node) ||
            !name.endsWith(MIME_SUFFIX) ||
            !guardEnforcesLine({
              guard: ROLLOUT_ID,
              file: filenameForContext(context),
              line: lineOf(context, node),
            })
          ) {
            return;
          }
          context.report({ node, messageId: "suffix", data: { name } });
        };
        return {
          VariableDeclarator(node) {
            if (!isAstNode(node) || !isIdentifier(node.id)) {
              return;
            }
            const init = unwrapExpression(node.init);
            const value = staticText(init);
            const holdsMimeType =
              (value !== null && MIME_SHAPE.test(value)) ||
              init?.type === "Identifier" ||
              init?.type === "MemberExpression";
            if (holdsMimeType) {
              report(node, node.id.name);
            }
          },
          // Only a renaming specifier chooses a name here; a plain one
          // repeats the name its declaration chose, reported there.
          ImportSpecifier(node) {
            if (
              isAstNode(node) &&
              isIdentifier(node.local) &&
              getImportedName(node) !== node.local.name
            ) {
              report(node, node.local.name);
            }
          },
          ExportSpecifier(node) {
            if (
              isAstNode(node) &&
              isIdentifier(node.exported) &&
              isIdentifier(node.local) &&
              node.local.name !== node.exported.name
            ) {
              report(node, node.exported.name);
            }
          },
        };
      },
    },
  },
});
