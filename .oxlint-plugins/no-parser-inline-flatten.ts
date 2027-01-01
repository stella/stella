import type { ESTree, Plugin } from "@oxlint/plugins";

// Parser helpers that accept Inline arrays and return text delegate to the
// legal-ast projection owner. Reading leaf text in such a helper loses numeric
// superscript boundaries. Detects declared string/string[] returns, imported
// Inline aliases, and member reads and destructuring of the nodes those
// arrays hold (through for-of, array-method callbacks and `children`). Inferred
// returns, local type aliases and opaque helper calls are outside this
// syntactic guard. Inline tree transforms and source DOM text readers, in the
// same helper or not, retain their separate contracts.
import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import {
  filenameForContext,
  getPropertyName,
  isAstNode,
  isIdentifier,
  memberPropertyName,
  resolveImportedExpressionForEnforcement,
} from "./utils.ts";

/** legal-ast exports whose text may run a raised number into its neighbour. */
export const RAW_PROJECTIONS: ReadonlySet<string> = new Set([
  "plainTextOf",
  "storedBlockText",
  "flattenInlineText",
]);

const unwrapType = (value: unknown) => {
  let node = isAstNode(value) ? value : null;
  while (
    node?.type === "TSTypeAnnotation" ||
    node?.type === "TSTypeOperator" ||
    node?.type === "TSParenthesizedType"
  ) {
    node = isAstNode(node.typeAnnotation) ? node.typeAnnotation : null;
  }
  return node;
};

export default {
  meta: { name: "no-parser-inline-flatten" },
  rules: {
    "no-parser-inline-flatten": {
      meta: {
        type: "problem",
        schema: [
          {
            type: "object",
            properties: { delivery: { type: "boolean" } },
            additionalProperties: false,
          },
        ],
        messages: {
          delivery:
            "Serve law and decision text through lawBlockText or corpusBlockTextProjection so script boundaries survive.",
          projection:
            "Project inline text through flattenInlineText from @stll/legal-ast/inline; use plainTextOf only for renderer offsets and cuts.",
        },
      },
      createOnce(context) {
        let delivery = false;
        const reportDelivery = (node: ESTree.Node) => {
          if (
            delivery &&
            guardEnforcesLine({
              guard: "corpus-text-delivery",
              file: filenameForContext(context),
              line: context.sourceCode.getLocFromIndex(node.range[0]).line,
            })
          ) {
            context.report({ node, messageId: "delivery" });
          }
        };
        const inlineNames = new Set<string>();
        const projections: boolean[] = [];
        // Names bound to the projection's Inline arrays and to their nodes.
        // Only a read through one of them is an inline leaf read; source
        // nodes the helper also reads keep their own `.text`.
        const arrays = new Set<string>();
        const nodes = new Set<string>();
        const isInlineArrayParameter = (parameter: unknown) => {
          if (!isAstNode(parameter)) {
            return false;
          }
          const array = unwrapType(parameter.typeAnnotation);
          if (array?.type !== "TSArrayType") {
            return false;
          }
          const element = unwrapType(array.elementType);
          return (
            element?.type === "TSTypeReference" &&
            isIdentifier(element.typeName) &&
            inlineNames.has(element.typeName.name)
          );
        };
        // An array of inline nodes: a tracked array, a node's children, or
        // an array method's result on one.
        const isInlineArray = (value: unknown): boolean => {
          if (isIdentifier(value)) {
            return arrays.has(value.name);
          }
          if (!isAstNode(value)) {
            return false;
          }
          if (value.type === "MemberExpression") {
            return (
              memberPropertyName(value) === "children" &&
              isInlineNode(value.object)
            );
          }
          if (value.type === "CallExpression" && isAstNode(value.callee)) {
            return (
              value.callee.type === "MemberExpression" &&
              isInlineArray(value.callee.object)
            );
          }
          return false;
        };
        const isInlineNode = (value: unknown): boolean =>
          (isIdentifier(value) && nodes.has(value.name)) ||
          (isAstNode(value) &&
            value.type === "MemberExpression" &&
            value.computed === true &&
            isInlineArray(value.object));
        const reportTextPattern = (pattern: unknown) => {
          if (!isAstNode(pattern) || pattern.type !== "ObjectPattern") {
            return;
          }
          for (const property of Array.isArray(pattern.properties)
            ? pattern.properties
            : []) {
            if (
              isAstNode(property) &&
              property.type === "Property" &&
              getPropertyName(property.key) === "text"
            ) {
              context.report({ node: property, messageId: "projection" });
            }
          }
        };
        // A binding that names one inline node: tracked, or read for `text`.
        const bindNode = (binding: unknown) => {
          if (isIdentifier(binding)) {
            nodes.add(binding.name);
            return;
          }
          reportTextPattern(binding);
        };
        const enterFunction = (value: unknown) => {
          if (!isAstNode(value)) {
            return;
          }
          const returned = unwrapType(value.returnType);
          const textReturn =
            returned?.type === "TSStringKeyword" ||
            (returned?.type === "TSArrayType" &&
              unwrapType(returned.elementType)?.type === "TSStringKeyword");
          const params = Array.isArray(value.params) ? value.params : [];
          const inlineParams = params.filter(isInlineArrayParameter);
          const projection = textReturn && inlineParams.length > 0;
          if (projection) {
            for (const parameter of inlineParams) {
              if (isIdentifier(parameter)) {
                arrays.add(parameter.name);
              }
            }
          }
          projections.push(projection);
        };
        const exitFunction = () => {
          projections.pop();
          if (!projections.includes(true)) {
            arrays.clear();
            nodes.clear();
          }
        };
        return {
          Program() {
            const options = context.options.at(0);
            delivery =
              typeof options === "object" &&
              options !== null &&
              "delivery" in options &&
              options.delivery === true;
            inlineNames.clear();
            projections.length = 0;
            arrays.clear();
            nodes.clear();
          },
          Property(node) {
            if (
              node.parent.type === "ObjectPattern" &&
              getPropertyName(node.key) === "plainText"
            ) {
              reportDelivery(node);
            }
          },
          ImportSpecifier(node) {
            if (RAW_PROJECTIONS.has(getPropertyName(node.imported) ?? "")) {
              reportDelivery(node);
            }
            if (getPropertyName(node.imported) === "Inline") {
              inlineNames.add(node.local.name);
            }
          },
          ArrowFunctionExpression: enterFunction,
          "ArrowFunctionExpression:exit": exitFunction,
          FunctionExpression: enterFunction,
          "FunctionExpression:exit": exitFunction,
          FunctionDeclaration: enterFunction,
          "FunctionDeclaration:exit": exitFunction,
          ForOfStatement(node) {
            if (!projections.includes(true) || !isInlineArray(node.right)) {
              return;
            }
            const left = node.left;
            if (isAstNode(left) && left.type === "VariableDeclaration") {
              for (const declaration of left.declarations) {
                bindNode(declaration.id);
              }
            }
          },
          // An array method's callback receives one inline node first.
          CallExpression(node) {
            if (
              !projections.includes(true) ||
              !isAstNode(node.callee) ||
              node.callee.type !== "MemberExpression" ||
              !isInlineArray(node.callee.object)
            ) {
              return;
            }
            const callback = node.arguments.at(0);
            if (
              isAstNode(callback) &&
              (callback.type === "ArrowFunctionExpression" ||
                callback.type === "FunctionExpression") &&
              Array.isArray(callback.params)
            ) {
              bindNode(callback.params.at(0));
            }
          },
          MemberExpression(node) {
            const property = memberPropertyName(node);
            if (
              (property === "plainText" &&
                memberPropertyName(node.parent) !== "length") ||
              (delivery &&
                RAW_PROJECTIONS.has(property ?? "") &&
                resolveImportedExpressionForEnforcement(context, node) !== null)
            ) {
              reportDelivery(node);
            }
            if (
              projections.includes(true) &&
              property === "text" &&
              isInlineNode(node.object)
            ) {
              context.report({ node, messageId: "projection" });
            }
          },
        };
      },
    },
  },
} satisfies Plugin;
