import { describe, expect, test } from "bun:test";

import { invoiceRenderRejection } from "@/api/lib/billing/invoice-pdf/document";
import { errorFields } from "@/api/lib/observability/failure";
import { readEvidence } from "@/api/lib/observability/failure-evidence";

describe("invoice renderer rejections", () => {
  test("a renderer that ended without answering names how it ended in the request record", () => {
    const error = invoiceRenderRejection({
      status: "rejected",
      reason: "crashed",
      diagnostics: [
        "The Typst renderer exited before it was ready (start_exit_1)",
        "stderr: error: Module not found",
      ],
      exit: { stage: "start", exitCode: 1, signalCode: null },
    });

    expect(error).toMatchObject({
      status: 503,
      message: "The invoice PDF renderer is temporarily unavailable.",
    });
    expect(errorFields(readEvidence(error))).toMatchObject({
      "error.cause.type": "TypstRendererExitError",
      "error.cause.code": "start_exit_1",
    });
  });

  test("a rejection the template caused carries no renderer cause", () => {
    const error = invoiceRenderRejection({
      status: "rejected",
      reason: "diagnostics",
      diagnostics: ["unknown variable: total"],
    });

    expect(error).toMatchObject({
      status: 409,
      message: "unknown variable: total",
    });
    expect(error.cause).toBeUndefined();
  });
});
