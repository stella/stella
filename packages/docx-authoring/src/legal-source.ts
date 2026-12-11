import {
  compileLegalSourceToDocument,
  compileLegalSourceToDocx,
} from "@stll/docx-core";
import type { LegalSourceCompileOptions } from "@stll/docx-core";

/**
 * Read a draft in stella's legal-source markup (GFM plus the `@title`,
 * `@clause`, `@schedule` and `@signatures` directives) into a document
 * model, with the compiler's report: the normalizations it applied, the
 * constructs it flags, or the errors that stop it. No bytes are written, so
 * this is the entry point for a runtime that only reports on a draft.
 */
export const compileLegalSourceDraft = (
  source: string,
  options?: LegalSourceCompileOptions,
) => compileLegalSourceToDocument(source, options);

/**
 * A legal-source draft as DOCX bytes, checked as a Word package before it
 * is returned, or the report of why it does not compile. Plain Markdown is
 * `markdownToStellaDocx` instead: the compiler derives numbering and
 * structure from the directives.
 */
export const compileLegalSourceDraftToDocx = async (
  source: string,
  options?: LegalSourceCompileOptions,
) => await compileLegalSourceToDocx(source, options);
