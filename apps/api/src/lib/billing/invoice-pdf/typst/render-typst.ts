import { Result } from "better-result";

import { prepareInvoicePrint } from "@stll/invoicing/print-layout";
import type {
  TypstRenderOutcome,
  TypstSession,
} from "@stll/invoicing/print-session";

import type { RenderInvoicePdfOptions } from "../render-helpers";
import { buildInvoiceTemplateData } from "./data";
import type { PdfA3Attachment } from "./pdfa";
import { toPdfA3 } from "./pdfa";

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
  const request = await prepareInvoicePrint({
    layout: invoice.layout,
    data: data.value,
    sellerLogo: invoice.sellerLogo?.bytes ?? null,
  });
  const outcome = await session.render(request);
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
