import * as v from "valibot";

import { INVOICE_PAYMENT_INSTRUCTIONS } from "@stll/api-contract/billing";

import { addressCountry } from "@/api/lib/billing/invoice-prefill.logic";
import { isDeploymentFeatureEnabled } from "@/api/lib/deployment-feature";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

/** A request for the printed invoice, never a record of payment. */
export const paymentInstructionRequest = v.strictObject({
  method: v.picklist(INVOICE_PAYMENT_INSTRUCTIONS),
  // Existing drafts and older clients acknowledge formats that cannot carry the request.
  xml: v.literal("unavailable"),
});

export const supportsPaymentInstruction = ({
  currency,
  buyerCountry,
  sellerCountry,
}: {
  currency: string;
  buyerCountry: string | null;
  sellerCountry: string | null;
}) =>
  currency === "CZK" &&
  addressCountry(buyerCountry) === "CZ" &&
  addressCountry(sellerCountry) === "CZ";

export const paymentInstructionRefusal = () =>
  new HandlerError({
    status: 409,
    code: "invoice_payment_instruction_unavailable",
    message:
      "This payment instruction needs a domestic CZK invoice for one matter.",
    hint: "Check the buyer and seller countries and currency. To use different payment instructions, create another draft.",
  });

export const paymentInstructionWritesEnabled = () =>
  isDeploymentFeatureEnabled("FEATURE_INVOICE_PAYMENT_INSTRUCTIONS");

export const paymentInstructionPaused = () =>
  new HandlerError({
    status: 409,
    code: "invoice_payment_instruction_paused",
    message: "Writing invoices with payment instructions is paused.",
    hint: "Ask an administrator before creating another draft.",
  });
