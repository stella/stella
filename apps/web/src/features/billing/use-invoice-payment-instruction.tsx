import { useId, useState } from "react";

import { useTranslations } from "use-intl";

import {
  INVOICE_PAYMENT_INSTRUCTIONS,
  type InvoicePaymentInstruction,
} from "@stll/api-contract/billing";
import { DottedDetail } from "@stll/ui/dotted-detail";
import { ToggleGroup, ToggleGroupItem } from "@stll/ui/toggle-group";

import { PAYMENT_XML_RESTRICTIONS } from "@/features/billing/invoice-export-formats";

type InvoicePaymentInstructionOptions = {
  offeredCurrency: string | undefined;
  currency: string | null;
};

export const useInvoicePaymentInstruction = ({
  offeredCurrency,
  currency,
}: InvoicePaymentInstructionOptions) => {
  const labelId = useId();
  const warningId = useId();
  const offerInstruction =
    offeredCurrency !== undefined && offeredCurrency === currency;
  const [instruction, setInstruction] =
    useState<InvoicePaymentInstruction | null>(null);
  const instructionUnavailable = instruction !== null && !offerInstruction;
  const text = useTranslations();
  const defaultLabel = text("billing.invoiceComposer.defaultInstruction");
  const unavailableReason = instructionUnavailable
    ? text("billing.invoiceComposer.instructionUnavailable", {
        option: defaultLabel,
      })
    : undefined;

  return {
    unavailableReason,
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
        <div className="flex min-w-0 flex-col items-start gap-1.5">
          <span id={labelId} className="text-sm font-medium">
            {text("billing.invoices.payments.method")}
          </span>
          <ToggleGroup
            aria-labelledby={labelId}
            aria-describedby={warningId}
            className="max-w-full flex-wrap"
            disabled={pending}
            size="sm"
            value={[instruction ?? "default"]}
            onValueChange={([value]) => {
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
            <ToggleGroupItem className="grow" value="default">
              {defaultLabel}
            </ToggleGroupItem>
            {INVOICE_PAYMENT_INSTRUCTIONS.map((method) => (
              <ToggleGroupItem
                key={method}
                className="grow"
                value={method}
                disabled={!offerInstruction}
              >
                {text(`billing.invoices.payments.methods.${method}`)}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          <p
            id={warningId}
            className="text-muted-foreground text-sm text-pretty"
            aria-live="polite"
          >
            {unavailableReason ?? (
              <>
                {text(
                  instruction === null
                    ? "billing.invoiceComposer.instructionDefault"
                    : "billing.invoiceComposer.instructionPrint",
                )}{" "}
                {text("billing.invoiceComposer.instructionLock")}{" "}
                <DottedDetail
                  structured
                  title={text("billing.invoiceComposer.xmlFormats")}
                  detail={
                    <div className="flex flex-col gap-2">
                      <p>{text("billing.invoiceComposer.xmlChoices")}</p>
                      <ul className="flex list-disc flex-col gap-1 ps-4">
                        {PAYMENT_XML_RESTRICTIONS.map(({ format, message }) => (
                          <li key={format}>{text(message)}</li>
                        ))}
                      </ul>
                      <p>{text("billing.invoiceComposer.xmlAlternatives")}</p>
                    </div>
                  }
                >
                  {text("billing.invoiceComposer.xmlFormats")}
                </DottedDetail>
              </>
            )}
          </p>
        </div>
      ) : null,
  };
};
