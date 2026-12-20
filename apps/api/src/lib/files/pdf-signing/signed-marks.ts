import { PDF, PdfDict, rgb } from "@libpdf/core";
import type {
  PdfArray,
  PdfObject,
  PDFPage,
  PdfRef,
  TextMarkupAnnotationOptions,
} from "@libpdf/core";
import { panic } from "better-result";

import { readDocMdpPermission } from "@/api/lib/files/pdf-signing/doc-mdp";

type MarkupSubtype = "Highlight" | "Underline" | "Squiggly" | "StrikeOut";

const addMarkup = (
  page: PDFPage,
  subtype: MarkupSubtype,
  options: TextMarkupAnnotationOptions,
): void => {
  switch (subtype) {
    case "Highlight": {
      page.addHighlightAnnotation(options);
      return;
    }
    case "Underline": {
      page.addUnderlineAnnotation(options);
      return;
    }
    case "Squiggly": {
      page.addSquigglyAnnotation(options);
      return;
    }
    case "StrikeOut": {
      page.addStrikeOutAnnotation(options);
      return;
    }
    default: {
      subtype satisfies never;
      panic(`Unhandled markup subtype: ${String(subtype)}`);
    }
  }
};

/** Field trees deeper than this are malformed; the walk stops there. */
const MAX_FIELD_DEPTH = 32;

/** The `P` of a FieldMDP transform in a signature's `/Reference`, if any. */
const fieldMdpTransformPermission = (
  signature: PdfDict | undefined,
  resolve: (ref: PdfRef) => PdfObject | null,
): number | undefined => {
  const references = signature?.getArray("Reference", resolve);
  for (let index = 0; index < (references?.length ?? 0); index += 1) {
    const reference = references?.at(index, resolve);
    const permission =
      reference instanceof PdfDict &&
      reference.getName("TransformMethod", resolve)?.value === "FieldMDP"
        ? reference.getDict("TransformParams", resolve)?.getNumber("P", resolve)
            ?.value
        : undefined;
    if (permission !== undefined) {
      return permission;
    }
  }
  return undefined;
};

/**
 * The strictest modification permission a signed field's lock grants, on the
 * same scale as DocMDP's (ISO 32000-2: `P` in the field's `/Lock` dictionary,
 * Table 236, and in the FieldMDP transform its signature carries, Table
 * 257); null when no signed field carries one. The field tree is read from
 * the catalog itself, so a lock set only in `/Lock` is seen too; a field is
 * signed when it, or a parent it inherits from, has a `/V`.
 */
const fieldLockPermission = (pdf: PDF): number | null => {
  const resolve = (ref: PdfRef): PdfObject | null => pdf.getObject(ref);
  let strictest: number | null = null;
  const consider = (permission: number | undefined) => {
    if (permission !== undefined) {
      strictest =
        strictest === null ? permission : Math.min(strictest, permission);
    }
  };
  const visit = (
    fields: PdfArray | undefined,
    inheritedValue: PdfDict | undefined,
    depth: number,
  ): void => {
    if (depth > MAX_FIELD_DEPTH) {
      return;
    }
    for (let index = 0; index < (fields?.length ?? 0); index += 1) {
      const field = fields?.at(index, resolve);
      if (!(field instanceof PdfDict)) {
        continue;
      }
      const value = field.getDict("V", resolve) ?? inheritedValue;
      if (value !== undefined) {
        consider(
          field.getDict("Lock", resolve)?.getNumber("P", resolve)?.value,
        );
        consider(fieldMdpTransformPermission(value, resolve));
      }
      visit(field.getArray("Kids", resolve), value, depth + 1);
    }
  };
  visit(
    pdf.getCatalog().getDict("AcroForm", resolve)?.getArray("Fields", resolve),
    undefined,
    0,
  );
  return strictest;
};

/** The annotation permission level; anything below it forbids annotations. */
const ANNOTATIONS_ALLOWED = 3;

/**
 * Whether a signature in the file forbids adding annotations: a
 * certification at P = 1 or 2, or a field lock at either.
 */
const signaturesForbidAnnotations = (pdf: PDF, source: Uint8Array) => {
  const certification = readDocMdpPermission({ pdf, source });
  const lock = fieldLockPermission(pdf);
  return (
    (certification !== null && certification < ANNOTATIONS_ALLOWED) ||
    (lock !== null && lock < ANNOTATIONS_ALLOWED)
  );
};

/** Preserve every signed byte and honor certification and field locks. */
export const openSignedMarks = async (source: Uint8Array) => {
  const pdf = await PDF.load(source);
  if (pdf.isEncrypted || pdf.canSaveIncrementally() !== null) {
    return "cannotAppend" as const;
  }
  if (signaturesForbidAnnotations(pdf, source)) {
    return "certified" as const;
  }
  const pages = pdf.getPages();
  return {
    mark: (
      number: number,
      subtype: MarkupSubtype,
      color: readonly [number, number, number],
      options: Omit<TextMarkupAnnotationOptions, "color">,
    ) => {
      const page = pages.at(number - 1);
      if (!page) {
        return false;
      }
      addMarkup(page, subtype, {
        ...options,
        color: rgb(color[0], color[1], color[2]),
      });
      return true;
    },
    pdf,
  };
};
