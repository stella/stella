/**
 * HTML character references left in a decision's body, read at the one
 * boundary every stored decision crosses.
 *
 * Readers decode the markup they parse once. A reference can still reach the
 * body when a reader parses XML (which knows five named references), reads a
 * JSON text field as it is, or when the publisher encoded the text twice
 * (`&amp;sect;`). Labels already read references at every depth
 * (`normalizePlainTextInput`); the body reads them the same way here, so no
 * source keeps `&sect;`, `&times;` or `&#189;` in court wording.
 *
 * A reference that would spell a control the boundary refuses stays as
 * printed: it is evidence of a broken text layer, never a reason to refuse a
 * decision that stored before.
 */

import { decodeHTMLStrict } from "entities";

import type { DocumentAst } from "@stll/legal-ast/document-ast";
import { mapChangedDocumentBlocks } from "@stll/legal-ast/document-ast";
import { hasDocumentBlocks } from "@stll/legal-ast/document-types";
import type { DecisionSection, EmptyAst } from "@stll/legal-ast/document-types";
import {
  mapDecisionTexts,
  normalizeWordHyphens,
} from "@stll/legal-ast/word-hyphens";

import { containsPlainTextControlCharacter } from "./plain-text-controls";

/** Every syntactic HTML character reference; the strict decoder decides. */
const CHARACTER_REFERENCE = /&(?:#[xX][\da-fA-F]+|#\d+|[a-zA-Z][\da-zA-Z]*);/gu;

/**
 * `text` with every decodable character reference read, at every encoding
 * depth; `text` itself when it holds none. Each changed pass replaces a
 * reference by a shorter text, so the loop ends.
 */
export const decodeBodyCharacterReferences = (text: string): string => {
  let current = text;
  while (current.includes("&")) {
    const next = current.replace(CHARACTER_REFERENCE, (reference) => {
      const decoded = decodeHTMLStrict(reference);
      return containsPlainTextControlCharacter(normalizeWordHyphens(decoded))
        ? reference
        : decoded;
    });
    if (next === current) {
      break;
    }
    current = next;
  }
  return current;
};

const decodeDecisionTexts = mapDecisionTexts(decodeBodyCharacterReferences);

type DecisionBody = {
  fulltext?: string | undefined;
  documentAst: DocumentAst | EmptyAst;
  sections?: DecisionSection[] | undefined;
};

/**
 * `decision` with references read in its full text, sections and every text
 * of its AST, further editions included. The decision itself when none
 * holds a reference.
 */
export const decodeCharacterReferencesInDecision = <T extends DecisionBody>(
  decision: T,
): T => {
  const decoded = decodeDecisionTexts(decision);
  const ast = decoded.documentAst;
  if (!hasDocumentBlocks(ast) || ast.furtherEditions === undefined) {
    return decoded;
  }
  const documentAst = mapChangedDocumentBlocks(
    ast,
    (blocks) =>
      decodeDecisionTexts({
        documentAst: {
          version: ast.version,
          source: ast.source,
          metadata: ast.metadata,
          blocks,
        },
      }).documentAst.blocks,
  );
  return documentAst === ast ? decoded : { ...decoded, documentAst };
};
