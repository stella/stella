// Only the shared editor may open unchecked documents. Signed incremental
// updates are limited to the signing pipeline and marked downloads.
import type { Plugin } from "@oxlint/plugins";

import {
  filenameForContext,
  getImportedName,
  isStringLiteral,
  isTestFile,
} from "./utils.ts";

const RULE_NAME = "no-direct-pdf-save";
const OWNER_PATH = "apps/api/src/lib/files/darkline-page-editor.ts";
const SIGNING_OWNERS = new Set(
  [
    "pdf-signing/archival-timestamp.ts",
    "pdf-signing/handoff-preflight.ts",
    "pdf-signing/sign-pdf.ts",
    "pdf-signing/validation-data.ts",
    "marked-pdf.ts",
  ].map((name) => `apps/api/src/lib/files/${name}`),
);
const FIXTURE_FILE_SUFFIX =
  ".oxlint-plugins/__fixtures__/no-direct-pdf-save.fixture.ts";
const OTHER_PDF_WRITERS = new Set([
  "@libpdf/core",
  "@cantoo/pdf-lib",
  "hummus",
  "muhammara",
  "mupdf",
  "pdf-lib",
  "pdfkit",
]);
const PDF_REWRITE_COMMANDS = new Set([
  "cpdf",
  "gs",
  "gswin64c",
  "mutool",
  "ocrmypdf",
  "pdfcpu",
  "pdftk",
  "qpdf",
]);

const isCommandText = (text: unknown): boolean =>
  typeof text === "string" &&
  PDF_REWRITE_COMMANDS.has(text.trim().split(/\s+/u).at(0) ?? "");

export default {
  meta: { name: RULE_NAME },
  rules: {
    [RULE_NAME]: {
      meta: {
        type: "problem",
        messages: {
          otherWriter: "Use the shared Darkline PDF engine.",
          restrictedHelper:
            "Open editable PDFs through openPdfEditor from @/api/lib/files/darkline-page-editor.",
        },
        schema: [],
      },
      createOnce(context) {
        let restrictEditor = false;
        return {
          before() {
            const filename = filenameForContext(context);
            restrictEditor =
              filename.endsWith(FIXTURE_FILE_SUFFIX) ||
              (filename.includes("apps/api/src/") &&
                !filename.endsWith(OWNER_PATH) &&
                !isTestFile(filename));
            return true;
          },
          ImportDeclaration(node) {
            if (!isStringLiteral(node.source)) {
              return;
            }
            if (OTHER_PDF_WRITERS.has(node.source.value)) {
              context.report({ node, messageId: "otherWriter" });
              return;
            }
            const editor = node.source.value === "@stll/pdf-engine/editor";
            const helper = node.source.value.endsWith(
              "/files/darkline-page-editor",
            );
            if (
              !restrictEditor ||
              (!editor && !helper) ||
              node.importKind === "type"
            ) {
              return;
            }
            const filename = filenameForContext(context);
            const signing = [...SIGNING_OWNERS].some((owner) =>
              filename.endsWith(owner),
            );
            for (const specifier of node.specifiers) {
              if (
                specifier.type === "ImportSpecifier" &&
                specifier.importKind === "type"
              ) {
                continue;
              }
              const name = getImportedName(specifier);
              if (
                specifier.type === "ImportNamespaceSpecifier" ||
                (editor && name === "DocumentEditor") ||
                (!signing &&
                  (editor
                    ? name === "SignatureField"
                    : name === "openSigningEditor" ||
                      name === "createSignatureField"))
              ) {
                context.report({
                  node: specifier,
                  messageId: "restrictedHelper",
                });
              }
            }
          },
          ImportExpression(node) {
            if (!isStringLiteral(node.source)) {
              return;
            }
            if (OTHER_PDF_WRITERS.has(node.source.value)) {
              context.report({ node, messageId: "otherWriter" });
            }
            if (
              restrictEditor &&
              (node.source.value === "@stll/pdf-engine/editor" ||
                node.source.value.endsWith("/files/darkline-page-editor"))
            ) {
              context.report({ node, messageId: "restrictedHelper" });
            }
          },
          ArrayExpression(node) {
            const first = Array.isArray(node.elements)
              ? node.elements.at(0)
              : undefined;
            if (isStringLiteral(first) && isCommandText(first.value)) {
              context.report({ node, messageId: "otherWriter" });
            }
          },
          TaggedTemplateExpression(node) {
            // The command is the template's first literal chunk.
            if (isCommandText(node.quasi.quasis.at(0)?.value.cooked)) {
              context.report({ node, messageId: "otherWriter" });
            }
          },
        };
      },
    },
  },
} satisfies Plugin;
