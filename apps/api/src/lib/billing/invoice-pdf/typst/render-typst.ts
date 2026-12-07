import { Result } from "better-result";

import type { InvoiceLayout } from "@stll/api-contract";

import {
  czechNonBreakingSpaces,
  sectionNonBreakingSpaces,
} from "../czech-typesetting";
import type { RenderInvoicePdfOptions } from "../render-helpers";
import chambersTemplatePath from "./chambers.typ" with { type: "file" };
import clarityTemplatePath from "./clarity.typ" with { type: "file" };
import commonModulePath from "./common.typ" with { type: "file" };
import { buildInvoiceTemplateData } from "./data";
import type { PaymentQr } from "./data";
import type { PdfA3Attachment } from "./pdfa";
import { toPdfA3 } from "./pdfa";
import { TYPST_INPUT_FILE_PATHS } from "./protocol";
import type { TypstRenderOutcome, TypstSession } from "./session";

const TEMPLATE_PATHS = {
  clarity: clarityTemplatePath,
  chambers: chambersTemplatePath,
} as const satisfies Record<InvoiceLayout, string>;

/**
 * A layout's Typst source and the shared module it imports, which reaches
 * the compiler as an input file beside the logo.
 */
export const loadInvoiceTemplate = async (layout: InvoiceLayout) => ({
  template: await Bun.file(TEMPLATE_PATHS[layout]).text(),
  files: {
    [TYPST_INPUT_FILE_PATHS.common]: await Bun.file(commonModulePath).bytes(),
  },
});

/** The template data's one string that is markup, not text. */
const QR_MARKUP_KEY = "svg" satisfies keyof PaymentQr;

/**
 * Typesets every string the PDF prints, labels and the user's own text
 * alike, as the document's language sets type. Czech has its own rules;
 * every language keeps a section sign with its number.
 */
const typesetFor = (lang: string) => {
  const typeset =
    lang === "cs" ? czechNonBreakingSpaces : sectionNonBreakingSpaces;
  return (key: string, value: unknown): unknown =>
    typeof value === "string" && key !== QR_MARKUP_KEY ? typeset(value) : value;
};

type RenderInvoiceWithTypstOptions = {
  invoice: RenderInvoicePdfOptions;
  session: TypstSession;
  attachments?: PdfA3Attachment[];
  createdAt: Date;
};

type TypstInvoiceRender =
  | {
      status: "rendered";
      pdf: Uint8Array;
      compileMs: number;
      /** Peak RSS of the renderer process so far. */
      peakRssBytes: number;
    }
  | Extract<TypstRenderOutcome, { status: "rejected" }>;

/**
 * Lays the invoice out with a Typst template in a bounded WASM worker, then
 * post-processes it into a PDF/A-3b document with the given attachments.
 */
export const renderInvoiceWithTypst = async ({
  invoice,
  session,
  attachments = [],
  createdAt,
}: RenderInvoiceWithTypstOptions) => {
  const data = buildInvoiceTemplateData(invoice);
  if (data.isErr()) {
    return Result.err(data.error);
  }
  const { template, files } = await loadInvoiceTemplate(invoice.layout);
  const outcome = await session.render({
    template,
    inputs: {
      invoice: JSON.stringify(data.value, typesetFor(data.value.lang)),
    },
    files:
      invoice.sellerLogo === null
        ? files
        : {
            ...files,
            [TYPST_INPUT_FILE_PATHS.sellerLogo]: invoice.sellerLogo.bytes,
          },
    format: "pdf",
  });
  if (outcome.status === "rejected") {
    return Result.ok(outcome satisfies TypstInvoiceRender);
  }
  const pdf = await toPdfA3(outcome.bytes, {
    title: data.value.title,
    lang: data.value.lang,
    createdAt,
    attachments,
  });
  return Result.ok({
    status: "rendered",
    pdf,
    compileMs: outcome.compileMs,
    peakRssBytes: outcome.peakRssBytes,
  } satisfies TypstInvoiceRender);
};
