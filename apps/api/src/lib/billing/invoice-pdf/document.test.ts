import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { SELLER_LOGO_REFUSAL_CODE } from "@stll/api-contract/seller-logo";
import { readFailureBrand } from "@stll/errors";

import {
  invoiceRenderRejection,
  printedSellerLogo,
  UNREADABLE_LOGO,
} from "@/api/lib/billing/invoice-pdf/document";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { errorFields } from "@/api/lib/observability/failure";
import { readEvidence } from "@/api/lib/observability/failure-evidence";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";

describe("a stored logo that cannot be read", () => {
  const unreadable = new HandlerError({
    status: 409,
    code: SELLER_LOGO_REFUSAL_CODE.unreadable,
    message: "The issuer logo could not be read.",
  });
  const read = async (unreadableLogo: keyof typeof UNREADABLE_LOGO) =>
    await printedSellerLogo({
      organizationId: mintAuthProviderId<"organization">(),
      seller: { logoS3Key: "org/seller-logos/logo.png", logoFormat: "png" },
      unreadableLogo,
      readLogo: async () => Result.err(unreadable),
    });

  test("refuses a member's export with the issuer's next step", async () => {
    const logs = installRecordingLogger();
    try {
      const result = await read(UNREADABLE_LOGO.refuse);
      expect(result.isErr() && result.error).toBe(unreadable);
      expect(logs.records).toEqual([]);
    } finally {
      logs.restore();
    }
  });

  test("leaves the logo off a link recipient's document and records why", async () => {
    const logs = installRecordingLogger();
    try {
      const result = await read(UNREADABLE_LOGO.omit);
      expect(result.isOk() && result.value).toBeNull();
      expect(JSON.stringify(logs.records)).toContain(
        "invoice_links.seller_logo_omitted",
      );
    } finally {
      logs.restore();
    }
  });
});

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

  test.each(["timeout", "memory", "crashed"] as const)(
    "a renderer %s rejection names its cause in telemetry",
    (reason) => {
      const error = invoiceRenderRejection({
        status: "rejected",
        reason,
        diagnostics: ["internal renderer detail"],
      });

      expect(error.status).toBe(503);
      expect(readFailureBrand(error)?.reason).toBe(
        `invoice_renderer_${reason}`,
      );
    },
  );

  test("a data rejection stays a conflict", () => {
    const error = invoiceRenderRejection({
      status: "rejected",
      reason: "output-too-large",
      diagnostics: [],
    });

    expect(readFailureBrand(error)?.reason).toBe("conflict");
  });
});
