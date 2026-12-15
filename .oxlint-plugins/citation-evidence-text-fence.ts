// Proves a local owner boundary, not arbitrary SQL data flow: a citation
// evidence writer must invoke the shared text-revision fence and graph transaction.
import { eslintCompatPlugin } from "@oxlint/plugins";
import { panic } from "better-result";
import { readFileSync } from "node:fs";

import {
  type Node,
  parseSource,
  type StringLiteral,
} from "../packages/scripts/src/syntax-tree.ts";
import {
  filenameForContext,
  getPropertyName,
  isAstNode,
  isFileIn,
  isIdentifier,
  isTestFile,
  resolveImport,
  unwrapExpression,
} from "./utils.ts";
import type { AstNode } from "./utils.ts";

const FENCE_MODULE = "apps/api/src/handlers/case-law/polarity/text-revision";
const GRAPH_MODULE = "apps/api/src/lib/case-law/citation-graph-transaction";
const FENCES = new Set([
  "citationTextRevisionFence",
  "citationTextRevisionFingerprintFence",
]);
const EVIDENCE_GROUP = "citationTextEvidenceColumns";

type SyntaxNode = Node;

const unchain = (node: SyntaxNode): SyntaxNode =>
  node.type === "ChainExpression" ? node.expression : node;
/** A call's arguments; `import()` reads as a call of its source and options. */
const callArguments = (node: SyntaxNode): SyntaxNode[] | undefined => {
  if (node.type === "CallExpression") {
    return node.arguments;
  }
  if (node.type === "ImportExpression") {
    return node.options === null ? [node.source] : [node.source, node.options];
  }
  return undefined;
};
const isStringLiteral = (node: SyntaxNode | undefined): node is StringLiteral =>
  node?.type === "Literal" && typeof node.value === "string";
/** An explicitly named `name: value` entry of an object literal. */
const namedEntry = (property: SyntaxNode) =>
  property.type === "Property" &&
  property.kind === "init" &&
  !property.method &&
  !property.shorthand &&
  !property.computed &&
  (property.key.type === "Identifier" || isStringLiteral(property.key))
    ? {
        name:
          property.key.type === "Identifier"
            ? property.key.name
            : property.key.value,
        value: property.value,
      }
    : undefined;

/** Read schema declarations without initializing the schema's runtime dependencies. */
export const citationEvidenceFieldsFrom = (contents: string) => {
  const source = parseSource("case-law.ts", contents).program;
  const declarations = source.body.flatMap((statement) => {
    const declaration =
      statement.type === "ExportNamedDeclaration"
        ? statement.declaration
        : statement;
    return declaration?.type === "VariableDeclaration"
      ? declaration.declarations
      : [];
  });
  const group = declarations.find(
    (declaration) =>
      declaration.id.type === "Identifier" &&
      declaration.id.name === EVIDENCE_GROUP,
  )?.init;
  const table = declarations.find(
    (declaration) =>
      declaration.id.type === "Identifier" &&
      declaration.id.name === "caseLawCitations",
  )?.init;
  if (
    group === undefined ||
    group === null ||
    group.type !== "ObjectExpression"
  ) {
    return panic(
      "citationTextEvidenceColumns must declare the citation evidence columns",
    );
  }
  const columns =
    table === undefined || table === null
      ? undefined
      : callArguments(unchain(table))?.at(1);
  if (
    columns?.type !== "ObjectExpression" ||
    !columns.properties.some(
      (property) =>
        property.type === "SpreadElement" &&
        property.argument.type === "Identifier" &&
        property.argument.name === EVIDENCE_GROUP,
    )
  ) {
    return panic(
      "citationTextEvidenceColumns is not spread into caseLawCitations",
    );
  }
  const drizzle = new Set<string>();
  const sql = new Set<string>();
  for (const property of group.properties) {
    const entry = namedEntry(property);
    if (entry === undefined) {
      return panic(
        "Citation evidence columns must have explicit property names",
      );
    }
    let builder = unchain(entry.value);
    for (
      let callee =
        builder.type === "CallExpression" ? builder.callee : undefined;
      callee?.type === "MemberExpression" &&
      !callee.computed &&
      callArguments(unchain(callee.object)) !== undefined;
      callee = builder.type === "CallExpression" ? builder.callee : undefined
    ) {
      builder = unchain(callee.object);
    }
    const columnName = callArguments(builder)?.at(0);
    if (
      !isStringLiteral(columnName) ||
      !/^[a-z_][a-z0-9_]*$/u.test(columnName.value)
    ) {
      return panic("Citation evidence columns must declare explicit SQL names");
    }
    drizzle.add(entry.name);
    sql.add(columnName.value);
  }
  if (drizzle.size === 0) {
    return panic("Citation evidence columns cannot be empty");
  }
  if (
    columns.properties.some((property) => {
      const entry = namedEntry(property);
      return entry !== undefined && drizzle.has(entry.name);
    })
  ) {
    return panic(
      "Citation evidence columns cannot be overridden outside their schema group",
    );
  }
  return { drizzle, sql };
};

let evidenceFields: ReturnType<typeof citationEvidenceFieldsFrom> | undefined;
const getEvidenceFields = () => {
  evidenceFields ??= citationEvidenceFieldsFrom(
    readFileSync(
      new URL("../apps/api/src/db/schema/case-law.ts", import.meta.url),
      "utf-8",
    ),
  );
  return evidenceFields;
};
const functionAncestors = (node: unknown): AstNode[] => {
  const functions: AstNode[] = [];
  if (!isAstNode(node)) {
    return functions;
  }
  let current = node.parent;
  while (isAstNode(current)) {
    if (
      current.type === "ArrowFunctionExpression" ||
      current.type === "FunctionExpression" ||
      current.type === "FunctionDeclaration"
    ) {
      functions.push(current);
    }
    current = current.parent;
  }
  return functions;
};

const isDerivedObject = (
  value: unknown,
  fields: ReadonlySet<string>,
): boolean => {
  const object = unwrapExpression(value);
  if (!isAstNode(object) || object.type !== "ObjectExpression") {
    return true;
  }
  if (!Array.isArray(object.properties)) {
    return true;
  }
  return object.properties.some((property) => {
    if (!isAstNode(property)) {
      return false;
    }
    if (property.type === "SpreadElement") {
      return true;
    }
    if (!fields.has(getPropertyName(property.key) ?? "")) {
      return false;
    }
    const expression = unwrapExpression(property.value);
    return !(
      isAstNode(expression) &&
      expression.type === "Literal" &&
      (expression.value === null ||
        (getPropertyName(property.key) === "citedPart" &&
          expression.value === "not-stated"))
    );
  });
};

export default eslintCompatPlugin({
  meta: { name: "citation-evidence-text-fence" },
  rules: {
    "citation-evidence-text-fence": {
      meta: {
        type: "problem",
        schema: [],
        messages: {
          missingFence:
            "Write derived citation evidence through a function that invokes the shared citation text-revision fence and canonical graph transaction.",
        },
      },
      createOnce(context) {
        const fields = getEvidenceFields();
        const evidenceAssignment = new RegExp(
          `\\b(?:${[...fields.sql].join("|")})"?\\s*=\\s*(?!NULL\\b)\\S`,
          "iu",
        );
        const writers: AstNode[] = [];
        const guarded = new Set<AstNode>();
        const isCitationTable = (node: unknown) => {
          const binding = resolveImport(context, node);
          return (
            binding?.imported === "caseLawCitations" &&
            binding.moduleId.startsWith("apps/api/src/db/schema")
          );
        };
        const isGraphCallback = (owner: AstNode) => {
          const call = owner.parent;
          if (
            !isAstNode(call) ||
            call.type !== "CallExpression" ||
            !Array.isArray(call.arguments) ||
            call.arguments.at(1) !== owner
          ) {
            return false;
          }
          const binding = resolveImport(context, unwrapExpression(call.callee));
          return (
            binding?.moduleId === GRAPH_MODULE &&
            binding.imported === "runCitationGraphTransaction"
          );
        };
        // This owner publishes decision text and derived citations in one graph-
        // admitted transaction; its decision row lock remains held until commit.
        const isAtomicPublicationOwner = (owner: AstNode) => {
          if (
            !isFileIn(context, [
              "apps/api/src/handlers/case-law/ingestion/pipeline/citations.ts",
            ]) ||
            !isAstNode(owner.parent) ||
            owner.parent.type !== "VariableDeclarator" ||
            !isIdentifier(owner.parent.id, "writeDecisionCitations") ||
            !Array.isArray(owner.params)
          ) {
            return false;
          }
          return owner.params.some((parameter) => {
            if (
              !isIdentifier(parameter, "tx") ||
              !isAstNode(parameter.typeAnnotation)
            ) {
              return false;
            }
            const type = parameter.typeAnnotation.typeAnnotation;
            return (
              isAstNode(type) &&
              type.type === "TSTypeReference" &&
              isIdentifier(type.typeName, "CitationGraphTransaction")
            );
          });
        };
        return {
          before() {
            writers.length = 0;
            guarded.clear();
            return !isTestFile(filenameForContext(context));
          },
          CallExpression(node) {
            if (!isAstNode(node)) {
              return;
            }
            const callee = unwrapExpression(node.callee);
            const imported = resolveImport(context, callee);
            if (
              imported?.moduleId === FENCE_MODULE &&
              FENCES.has(imported.imported)
            ) {
              const owner = functionAncestors(node).at(0);
              if (owner !== undefined) {
                guarded.add(owner);
              }
              return;
            }
            if (
              !isAstNode(callee) ||
              callee.type !== "MemberExpression" ||
              !["set", "values"].includes(
                getPropertyName(callee.property) ?? "",
              )
            ) {
              return;
            }
            const mutation = unwrapExpression(callee.object);
            if (!isAstNode(mutation) || mutation.type !== "CallExpression") {
              return;
            }
            const method = unwrapExpression(mutation.callee);
            if (
              !isAstNode(method) ||
              method.type !== "MemberExpression" ||
              !["update", "insert"].includes(
                getPropertyName(method.property) ?? "",
              ) ||
              !Array.isArray(mutation.arguments) ||
              !isCitationTable(mutation.arguments.at(0)) ||
              !Array.isArray(node.arguments) ||
              !isDerivedObject(node.arguments.at(0), fields.drizzle)
            ) {
              return;
            }
            writers.push(node);
          },
          TaggedTemplateExpression(node) {
            if (!isAstNode(node)) {
              return;
            }
            const quasi = node.quasi;
            if (
              !isAstNode(quasi) ||
              !Array.isArray(quasi.quasis) ||
              !Array.isArray(quasi.expressions)
            ) {
              return;
            }
            const parts: string[] = [];
            for (const [index, part] of quasi.quasis.entries()) {
              if (
                !isAstNode(part) ||
                typeof part.value !== "object" ||
                !("raw" in part.value)
              ) {
                return;
              }
              parts.push(part.value.raw);
              parts.push(
                isCitationTable(quasi.expressions.at(index))
                  ? "case_law_citations"
                  : "__value__",
              );
            }
            const text = parts.join("");
            if (
              /\b(?:UPDATE|INSERT\s+INTO)\s+case_law_citations\b/iu.test(
                text,
              ) &&
              (evidenceAssignment.test(text) ||
                /\bINSERT\s+INTO\s+case_law_citations\b/iu.test(text))
            ) {
              writers.push(node);
            }
          },
          "Program:exit"() {
            for (const writer of writers) {
              if (
                !functionAncestors(writer).some(
                  (owner) =>
                    (guarded.has(owner) && isGraphCallback(owner)) ||
                    isAtomicPublicationOwner(owner),
                )
              ) {
                context.report({ node: writer, messageId: "missingFence" });
              }
            }
          },
        };
      },
    },
  },
});
