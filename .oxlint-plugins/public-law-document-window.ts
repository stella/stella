// Keep the public law pages' routes on the windowed document reads.
//
// A public law page renders on the server, and one server render holds many
// times the size of the document it renders: the parsed read, the
// dehydrated query state and the markup. The page reads a statute through
// its page reads (`statuteBySlugOptions`, `publicStatuteOptions`), which ask
// the API for the act's head within a fixed budget
// (`SERVER_RENDER_DOCUMENT_WINDOW`), and the browser reads the rest after
// the page is on screen (`useStatuteDocument`). A route module that read the
// whole act instead would make one server render grow with the act again.
//
// Under `apps/web/src/routes/law/` (the config scopes the rule there), the
// rule reports:
//   import { statuteOptions } from "@/features/statutes/queries/statutes";
//   import { statuteOptions as whole } from "../features/.../statutes";
//   import * as statutes from "@/features/statutes/queries/statutes";
//   const { statuteOptions } = await import("@/features/...");
//   import { api } from "@/lib/api";   // a raw read skips the window
//   export { statuteOptions } from "@/features/statutes/queries/statutes";
// A type-only import is erased and stays allowed.
//
// Detection boundary: static and dynamic imports whose specifier is a
// string the rule can read; an unreadable dynamic specifier is reported,
// since the scope must be provably free of the whole read. A value reached
// through another module (a feature hook that reads the whole act) is the
// sanctioned shape: the whole read belongs to the browser-side hook that
// owns it, which never runs on a server.

import { eslintCompatPlugin } from "@oxlint/plugins";
import type { Context, Ranged } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import {
  canonicalModuleId,
  filenameForContext,
  isAstNode,
  repoRelativeFilename,
  staticStringValue,
} from "./utils.ts";

const RULE_NAME = "public-law-document-window";

// The module that owns the statute reads, and its reads of a whole act.
const STATUTE_READS = "apps/web/src/features/statutes/queries/statutes";
const WHOLE_DOCUMENT_READS: ReadonlySet<string> = new Set(["statuteOptions"]);
// The raw API client: a read through it chooses no window at all.
const API_CLIENT = "apps/web/src/lib/api";

type ImportSite = Ranged & {
  type: string;
  importKind?: unknown;
  exportKind?: unknown;
};

const isTypeOnly = (node: ImportSite): boolean =>
  node.importKind === "type" || node.exportKind === "type";

const specifierName = (node: unknown): string | null => {
  if (!isAstNode(node)) {
    return null;
  }
  if (node.type === "Identifier" && typeof node.name === "string") {
    return node.name;
  }
  return typeof node.value === "string" ? node.value : null;
};

export default eslintCompatPlugin({
  meta: { name: RULE_NAME },
  rules: {
    [RULE_NAME]: {
      meta: {
        type: "problem",
        messages: {
          wholeRead:
            "A public law route reads the act through its page reads (statuteBySlugOptions, publicStatuteOptions), which carry a bounded head; `{{name}}` reads the whole act, so a server render would grow with it. Read the rest in the browser with useStatuteDocument.",
          wholeModule:
            "A public law route may not take the statute reads module whole: it holds reads of the whole act. Import the page reads by name.",
          rawApi:
            "A public law route may not call the API client directly: a raw read carries no document window. Use the feature's page reads.",
          unreadable:
            "A public law route may not load a module the rule cannot read: the route must be provably free of reads of a whole act.",
        },
      },
      createOnce(context: Context) {
        let importer = "";
        type Report = Parameters<Context["report"]>[0] & { node: Ranged };
        // A new guard enforces the lines a change touches until its rollout
        // date (scripts/guard-rollouts/public-law-document-window.json).
        const report = (descriptor: Report) => {
          if (
            guardEnforcesLine({
              guard: RULE_NAME,
              file: filenameForContext(context),
              line: context.sourceCode.getLocFromIndex(descriptor.node.range[0])
                .line,
            })
          ) {
            context.report(descriptor);
          }
        };
        const moduleOf = (source: unknown): string | null => {
          const specifier = staticStringValue(source);
          return specifier === null
            ? null
            : canonicalModuleId(specifier, importer);
        };
        const checkModule = (
          node: ImportSite,
          source: unknown,
          specifiers: readonly unknown[] | null,
        ) => {
          if (isTypeOnly(node)) {
            return;
          }
          const module = moduleOf(source);
          if (module === API_CLIENT) {
            report({ node, messageId: "rawApi" });
            return;
          }
          if (module !== STATUTE_READS) {
            return;
          }
          if (specifiers === null) {
            report({ node, messageId: "wholeModule" });
            return;
          }
          for (const specifier of specifiers) {
            if (!isAstNode(specifier)) {
              continue;
            }
            if (
              specifier.type === "ImportNamespaceSpecifier" ||
              specifier.type === "ImportDefaultSpecifier" ||
              specifier.type === "ExportNamespaceSpecifier"
            ) {
              report({ node: specifier, messageId: "wholeModule" });
              continue;
            }
            if (
              specifier.importKind === "type" ||
              specifier.exportKind === "type"
            ) {
              continue;
            }
            const name =
              specifier.type === "ImportSpecifier"
                ? specifierName(specifier.imported)
                : specifierName(specifier.local);
            if (name !== null && WHOLE_DOCUMENT_READS.has(name)) {
              report({
                node: specifier,
                messageId: "wholeRead",
                data: { name },
              });
            }
          }
        };
        return {
          before() {
            importer = repoRelativeFilename(context);
            return true;
          },
          ImportDeclaration(node) {
            checkModule(node, node.source, node.specifiers);
          },
          ExportNamedDeclaration(node) {
            if (node.source !== null) {
              checkModule(node, node.source, node.specifiers);
            }
          },
          ExportAllDeclaration(node) {
            checkModule(node, node.source, null);
          },
          ImportExpression(node) {
            if (staticStringValue(node.source) === null) {
              report({ node, messageId: "unreadable" });
              return;
            }
            // A dynamic import yields the whole module.
            checkModule(node, node.source, null);
          },
        };
      },
    },
  },
});
