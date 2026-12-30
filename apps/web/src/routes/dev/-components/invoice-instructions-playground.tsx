import { useTranslations } from "use-intl";

import { INVOICE_PAYMENT_INSTRUCTIONS } from "@stll/api-contract/billing";
import { API_VERSION_CONFLICT_ERROR_CODE } from "@stll/api-contract/error";

import { InvoiceTransitionButton } from "@/features/billing/invoice-transition";
import { APIError } from "@/lib/errors/api";

// Show the refusal inside the open dialog without issuing an invoice.
export const InvoiceInstructionsPlayground = () => {
  const t = useTranslations();
  return (
    <div className="flex flex-wrap gap-4">
      {INVOICE_PAYMENT_INSTRUCTIONS.map((paymentInstruction) => (
        <div key={paymentInstruction} className="flex items-center gap-2">
          {t(`billing.invoices.payments.methods.${paymentInstruction}`)}
          <InvoiceTransitionButton
            action="finalize"
            size="sm"
            transition={{
              paymentInstruction,
              state: { type: "idle" },
              version: "2026-01-15T10:00:00.000Z",
              isOutdated: false,
              check: { pending: false, run: () => undefined },
              run: async () => ({
                type: "refused",
                error: new APIError({
                  status: 409,
                  code: API_VERSION_CONFLICT_ERROR_CODE,
                  message: t("billing.invoices.changedMeanwhile"),
                }),
              }),
            }}
          >
            {t("billing.invoices.finalize")}
          </InvoiceTransitionButton>
        </div>
      ))}
    </div>
  );
};
