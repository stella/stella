import { useId, useState } from "react";

import { useTranslations } from "use-intl";

import {
  INVOICE_PAYMENT_INSTRUCTIONS,
  type InvoicePaymentInstruction,
} from "@stll/api-contract/billing";
import { isolatedText } from "@stll/api-contract/display-name";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";

import { UNAVAILABLE_XML_LABELS } from "@/features/billing/invoice-export-formats";
import { useFormatter } from "@/i18n/formatting-context";

type InvoicePaymentInstructionOptions = {
  offeredCurrency: string | undefined;
  currency: string | null;
};

export const useInvoicePaymentInstruction = ({
  offeredCurrency,
  currency,
}: InvoicePaymentInstructionOptions) => {
  const format = useFormatter();
  const warningId = useId();
  const offerInstruction =
    offeredCurrency !== undefined && offeredCurrency === currency;
  const [instruction, setInstruction] =
    useState<InvoicePaymentInstruction | null>(null);
  const instructionUnavailable = instruction !== null && !offerInstruction;
  const text = useTranslations();

  return {
    unavailable: instructionUnavailable,
    reviewDraft: instruction !== null,
    allowed: (issue: boolean) =>
      !instructionUnavailable && !(issue && instruction !== null),
    request:
      instruction === null
        ? {}
        : {
            paymentInstruction: {
              method: instruction,
              xml: "unavailable" as const,
            },
          },
    control: ({ pending, editing }: { pending: boolean; editing: boolean }) =>
      !editing && (offerInstruction || instruction !== null) ? (
        <div className="flex flex-col gap-2">
          <p id={warningId} className="text-sm">
            {text("billing.invoiceComposer.xmlChoices", {
              formats: format.list(
                UNAVAILABLE_XML_LABELS.map((label) =>
                  isolatedText(
                    typeof label === "string" ? text(label) : label.name,
                  ),
                ),
              ),
            })}
          </p>
          <Select
            disabled={pending}
            value={instruction ?? "default"}
            onValueChange={(value) => {
              if (value === "default") {
                setInstruction(null);
              } else if (offerInstruction) {
                const method = INVOICE_PAYMENT_INSTRUCTIONS.find(
                  (entry) => entry === value,
                );
                if (method) {
                  setInstruction(method);
                }
              }
            }}
          >
            <SelectTrigger
              aria-describedby={warningId}
              aria-label={text("billing.invoices.payments.method")}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="default">
                {text("billing.invoiceComposer.defaultInstruction")}
              </SelectItem>
              {INVOICE_PAYMENT_INSTRUCTIONS.map((method) => (
                <SelectItem
                  key={method}
                  value={method}
                  disabled={!offerInstruction}
                >
                  {text(`billing.invoices.payments.methods.${method}`)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          {instruction !== null && (
            <p className="text-sm">
              {text(
                instructionUnavailable
                  ? "billing.invoiceComposer.instructionUnavailable"
                  : "billing.invoiceComposer.instructionNotice",
              )}
            </p>
          )}
        </div>
      ) : null,
  };
};
