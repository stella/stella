import { panic } from "better-result";

import {
  validateAst,
  validationSignal,
} from "@stll/case-law-parsers/validate-ast";
import type { Block } from "@stll/legal-ast/document-ast";

import { projectSkCourtsDocument } from "@/api/handlers/case-law/ingestion/retention/sources/sk-courts-document";
import { SK_COLLECTION_PDF_MAX_BYTES } from "@/api/lib/legal-search/sk-collection-enrichment";

/**
 * What comparing a parsed Slovak decision with its own PDF found. `passed`
 * says the comparison saw no loss; it is no proof that the text is complete.
 */
export type SkDocumentCheck =
  | { status: "passed" }
  | { status: "failed"; codes: readonly string[] }
  /** The PDF could not be read for the comparison, so nothing was compared. */
  | { status: "unchecked"; reason: string };

/** The parser left out a line as a page header that the file does not print. */
const UNACCOUNTED_PAGE_HEADER = "UNACCOUNTED_PAGE_HEADER";

type CheckSkDocumentOptions = {
  pdfBytes: Uint8Array;
  blocks: Block[];
  header: Parameters<typeof projectSkCourtsDocument>[1];
};

export const checkSkDocument = async ({
  pdfBytes,
  blocks,
  header,
}: CheckSkDocumentOptions): Promise<SkDocumentCheck> => {
  const projection = await projectSkCourtsDocument(
    pdfBytes,
    header,
    SK_COLLECTION_PDF_MAX_BYTES,
  );
  switch (projection.type) {
    case "unreadable":
    case "no-text":
      return { status: "unchecked", reason: projection.reason };
    case "source": {
      if (projection.unaccountedHeaders > 0) {
        return { status: "failed", codes: [UNACCOUNTED_PAGE_HEADER] };
      }
      const result = validateAst(projection.source, blocks, projection.options);
      return validationSignal(result)?.level === "error"
        ? {
            status: "failed",
            codes: result.issues
              .filter(({ severity }) => severity === "error")
              .map(({ code }) => code),
          }
        : { status: "passed" };
    }
    default:
      projection satisfies never;
      return panic(
        `Unhandled document projection: ${JSON.stringify(projection)}`,
      );
  }
};
