import { useState } from "react";

import { useTranslations } from "use-intl";

import { API_VERSION_CONFLICT_ERROR_CODE } from "@stll/api-contract/error";
import { cents } from "@stll/money";
import { Button } from "@stll/ui/button";
import { DetailsGrid, DetailsItem } from "@stll/ui/details-grid";

import {
  BillingCard,
  BillingCardBody,
} from "@/components/billing/billing-card.pending";
import { formatCurrencyAmount } from "@/components/billing/format-currency";
import {
  InvoiceIssueActions,
  InvoiceIssueStep,
  InvoiceSaveResult,
} from "@/components/billing/invoice-composer";
import {
  ComposerFooterFrame,
  ComposerFrame,
  ComposerLead,
} from "@/components/billing/invoice-composer.pending";
import { InvoiceTransitionButton } from "@/features/billing/invoice-transition";
import { useInvoicePaymentInstruction } from "@/features/billing/use-invoice-payment-instruction";
import { APIError } from "@/lib/errors/api";

const currency = "CZK";
const updatedAt = "2026-01-15T10:00:00.000Z";

// Keep the example local. Confirming exercises the stale draft response.
export const InvoiceInstructionsPlayground = () => {
  const t = useTranslations();
  const payment = useInvoicePaymentInstruction({
    offeredCurrency: currency,
    currency,
  });
  const [result, setResult] = useState<"draft" | "issued" | "review" | null>(
    null,
  );
  const method = payment.request.paymentInstruction?.method;
  const totalAmount = cents(435_600);
  const lead = (
    <ComposerLead
      detail={t("billing.invoiceComposer.vatSummary", {
        net: formatCurrencyAmount(360_000, currency),
        vat: formatCurrencyAmount(75_600, currency),
      })}
    >
      {formatCurrencyAmount(totalAmount, currency)}
    </ComposerLead>
  );
  const buyer = `${t("common.emptyScreen.example")} · Studio Linde`;
  const dueDate = "2027-01-15";
  if (result === "draft" || result === "issued") {
    return (
      <InvoiceSaveResult
        buyerName={buyer}
        title={t(
          result === "issued"
            ? "billing.invoiceComposer.issuedWithoutNumberTitle"
            : "billing.invoiceComposer.draftSavedTitle",
        )}
        invoice={{ totalAmount, currency, dueDate }}
        paymentInstruction={method}
        status="saved"
      >
        <Button onClick={() => setResult(null)} variant="ghost">
          {t("common.back")}
        </Button>
        {method !== undefined && (
          <Button onClick={() => setResult("review")}>
            {t("billing.invoiceComposer.openInvoice")}
          </Button>
        )}
      </InvoiceSaveResult>
    );
  }
  if (result === "review" && method !== undefined) {
    return (
      <ComposerFrame
        lead={lead}
        navigation={null}
        footer={
          <ComposerFooterFrame step="issue">
            <Button onClick={() => setResult(null)} variant="ghost">
              {t("common.back")}
            </Button>
            <InvoiceTransitionButton
              action="finalize"
              transition={{
                paymentReview: {
                  updatedAt,
                  method,
                  buyerName: buyer,
                  totalAmount,
                  currency,
                },
                state: { type: "idle" },
                version: updatedAt,
                isOutdated: false,
                check: { pending: false, run: () => undefined },
                run: async () =>
                  await Promise.resolve({
                    type: "refused",
                    error: new APIError({
                      status: 409,
                      code: API_VERSION_CONFLICT_ERROR_CODE,
                      message: t("billing.invoices.changedMeanwhile"),
                    }),
                  }),
              }}
            >
              {t("billing.invoiceComposer.issueInvoice")}
            </InvoiceTransitionButton>
          </ComposerFooterFrame>
        }
      >
        <BillingCard title={t("billing.invoices.statuses.draft")}>
          <BillingCardBody>
            <DetailsGrid variant="list">
              <DetailsItem label={t("billing.invoiceComposer.buyer")}>
                <bdi>{buyer}</bdi>
              </DetailsItem>
              <DetailsItem label={t("billing.invoices.payments.method")}>
                {t(`billing.invoices.payments.methods.${method}`)}
              </DetailsItem>
            </DetailsGrid>
          </BillingCardBody>
        </BillingCard>
      </ComposerFrame>
    );
  }
  return (
    <ComposerFrame
      lead={lead}
      navigation={null}
      footer={
        <ComposerFooterFrame step="issue">
          <InvoiceIssueActions
            reviewDraft={payment.reviewDraft}
            onSave={(issue) => setResult(issue ? "issued" : "draft")}
          />
        </ComposerFooterFrame>
      }
    >
      <InvoiceIssueStep
        blockers={[]}
        clientId={null}
        onDetails={undefined}
        buyerName={buyer}
        dueDate={dueDate}
        lineCount={3}
        reviewDraft={payment.reviewDraft}
      >
        {payment.control({ pending: false, editing: false })}
      </InvoiceIssueStep>
    </ComposerFrame>
  );
};
