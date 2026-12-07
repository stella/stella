import { panic } from "better-result";

import { invoiceFixture } from "@/api/lib/billing/invoice-pdf/typst/fixtures";
import { renderInvoiceWithTypst } from "@/api/lib/billing/invoice-pdf/typst/render-typst";
import { openTypstSession } from "@/api/lib/billing/invoice-pdf/typst/session";

const PDF_HEADER = "%PDF-";
const CREATED_AT = new Date("2026-01-01T00:00:00.000Z");

/**
 * Renders a one-line invoice through the renderer process the runtime
 * resolves, as an export does: in the image, the bundle in the runtime worker
 * directory with its WASM compiler, fonts and template, then the PDF/A pass.
 */
export const checkTypstInvoiceRenderer = async (): Promise<void> => {
  const session = openTypstSession();
  try {
    const rendered = await renderInvoiceWithTypst({
      invoice: invoiceFixture(1),
      session,
      createdAt: CREATED_AT,
    });
    if (rendered.isErr()) {
      panic(`the sample invoice has invalid data: ${rendered.error.message}`);
    }
    if (rendered.value.status !== "rendered") {
      panic(
        `the Typst renderer rejected the sample invoice (${rendered.value.reason}): ${rendered.value.diagnostics.join("; ")}`,
      );
    }
    const header = new TextDecoder().decode(
      rendered.value.pdf.subarray(0, PDF_HEADER.length),
    );
    if (header !== PDF_HEADER) {
      panic("the Typst renderer returned bytes that are not a PDF");
    }
  } finally {
    await session.close();
  }
};
