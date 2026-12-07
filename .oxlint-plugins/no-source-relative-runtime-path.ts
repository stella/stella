// A runtime path built from the module's own source location exists only in a
// source checkout. The API image runs bundles from /app (server, scripts,
// workers in /app/runtime/workers) and ships no source tree and no
// node_modules, so `new URL("worker.ts", import.meta.url)` names a file that
// is not there, and `import.meta.resolve("pkg/asset")` a package that is not
// installed. Such a path fails only in the image, at the first call that
// reaches it.
//
// Flagged, outside tests (each a source-relative runtime path):
//   new URL("worker.ts", import.meta.url)        (any `import.meta.url` read)
//   path.join(import.meta.dir, "dict.txt")       (`dir`, `dirname`, `path`,
//   import.meta.resolve("pkg/wasm")               `filename`, `resolve`)
//   path.join(__dirname, "x"), __filename
//   require.resolve("pkg")
//
// Accepted:
//   import wasmPath from "#pkg.wasm" with { type: "file" }   (the bundler
//     ships the asset beside the bundle and rewrites the path)
//   resolveRuntimeWorkerPath({ outputFile, sourceDir: import.meta.dir,
//     sourceFile: "worker.ts" })  and the other resolvers exported by
//     apps/api/src/lib/runtime-worker-path.ts: the owner prefers the path the
//     image's environment names and falls back to the source checkout. Only
//     an inline `sourceDir` property of the resolver's argument is accepted.
//   import.meta.main, import.meta.env; Bun.main (the running entry itself)
//
// Boundary: syntactic. Paths that never touch the module location (a
// relative string resolved against the working directory) are outside it.
// A module that is never bundled into an image (a build tool, a test helper)
// is excluded in `oxlint.config.ts`; one that is bundled but reads its source
// location on purpose carries a reasoned disable.

import { eslintCompatPlugin } from "@oxlint/plugins";
import type { Context } from "@oxlint/plugins";

import {
  type AstNode,
  filenameForContext,
  getPropertyName,
  invokedCallee,
  isAstNode,
  isImportedFrom,
  isTestFile,
  isUnshadowedGlobalIdentifier,
  memberPropertyName,
  unwrapExpression,
} from "./utils.ts";

const RULE_NAME = "no-source-relative-runtime-path";
const SOURCE_LOCATION_PROPERTIES = new Set([
  "dir",
  "dirname",
  "filename",
  "path",
  "resolve",
  "url",
]);
const COMMONJS_LOCATION_GLOBALS = new Set(["__dirname", "__filename"]);
const RUNTIME_PATH_OWNER = "apps/api/src/lib/runtime-worker-path";
const RUNTIME_PATH_RESOLVERS = new Set([
  "resolveOcrPdfFontPath",
  "resolveRuntimeWorkerPath",
  "resolveYaraRulesDir",
]);

const isImportMeta = (node: unknown): boolean =>
  isAstNode(node) &&
  node.type === "MetaProperty" &&
  getPropertyName(node.meta) === "import" &&
  getPropertyName(node.property) === "meta";

const parentOf = (node: AstNode): AstNode | null =>
  isAstNode(node.parent) ? node.parent : null;

// `resolver({ sourceDir: import.meta.dir, ... })` with `resolver` imported
// from the runtime path owner.
const isOwnedSourceDir = (context: Context, member: AstNode): boolean => {
  if (memberPropertyName(member) !== "dir") {
    return false;
  }
  let value = member;
  let property = parentOf(value);
  while (property !== null && unwrapExpression(property) === value) {
    value = property;
    property = parentOf(value);
  }
  if (
    property === null ||
    property.type !== "Property" ||
    property.computed === true ||
    getPropertyName(property.key) !== "sourceDir"
  ) {
    return false;
  }
  const object = parentOf(property);
  const call = object === null ? null : parentOf(object);
  return (
    object !== null &&
    object.type === "ObjectExpression" &&
    call !== null &&
    call.type === "CallExpression" &&
    Array.isArray(call.arguments) &&
    call.arguments.at(0) === object &&
    isImportedFrom({
      context,
      node: invokedCallee(call),
      modules: [RUNTIME_PATH_OWNER],
      names: RUNTIME_PATH_RESOLVERS,
    })
  );
};

const MESSAGE =
  'A path built from this module\'s source location does not exist in the API image, which runs bundles from /app without the source tree or node_modules. Import the asset with `with { type: "file" }`, or resolve a spawned entry or runtime directory through @/api/lib/runtime-worker-path (passing `sourceDir: import.meta.dir`).';

export default eslintCompatPlugin({
  meta: { name: RULE_NAME },
  rules: {
    [RULE_NAME]: {
      meta: {
        type: "problem",
        docs: {
          description:
            "Reject runtime paths built from the module's own source location.",
        },
        messages: { sourceRelative: MESSAGE },
        schema: [],
      },
      createOnce(context) {
        const skip = () => isTestFile(filenameForContext(context));
        return {
          MemberExpression(node) {
            if (!isAstNode(node) || skip()) {
              return;
            }
            if (isImportMeta(node.object)) {
              const property = memberPropertyName(node);
              if (
                property !== null &&
                SOURCE_LOCATION_PROPERTIES.has(property) &&
                !isOwnedSourceDir(context, node)
              ) {
                context.report({ node, messageId: "sourceRelative" });
              }
              return;
            }
            if (
              memberPropertyName(node) === "resolve" &&
              isAstNode(node.object) &&
              node.object.type === "Identifier" &&
              node.object.name === "require" &&
              isUnshadowedGlobalIdentifier(context, node.object)
            ) {
              context.report({ node, messageId: "sourceRelative" });
            }
          },
          Identifier(node) {
            if (
              !isAstNode(node) ||
              typeof node.name !== "string" ||
              !COMMONJS_LOCATION_GLOBALS.has(node.name) ||
              skip()
            ) {
              return;
            }
            const parent = parentOf(node);
            const isName =
              parent !== null &&
              parent.computed !== true &&
              ((parent.type === "MemberExpression" &&
                parent.property === node) ||
                (parent.type === "Property" && parent.key === node));
            if (isName || !isUnshadowedGlobalIdentifier(context, node)) {
              return;
            }
            context.report({ node, messageId: "sourceRelative" });
          },
        };
      },
    },
  },
});
