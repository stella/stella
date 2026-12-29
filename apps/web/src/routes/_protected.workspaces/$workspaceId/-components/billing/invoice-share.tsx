import { useTranslations } from "use-intl";

import { formatCurrencyAmount } from "@/components/billing/format-currency";

import {
  type InvoiceBalance,
  isOwed,
  matterRefunds,
} from "./matter-outstanding.logic";

/** Leave the issued share in the total column. A payment applies to the whole
 * document, so there is no remaining figure to assign to a partial share. */
export const InvoiceShare = ({ invoice }: { invoice: InvoiceBalance }) => {
  const t = useTranslations("billing.invoices.payments");
  const { matterShare, totalAmount, currency, settlement, outstandingAmount } =
    invoice;
  const share = formatCurrencyAmount(matterShare, currency);
  if (matterShare !== totalAmount) {
    return share;
  }
  const balance = () => {
    if (settlement.kind === "overpaid") {
      const refund = matterRefunds([invoice])?.at(0);
      return (
        refund &&
        t("refundAmount", {
          amount: formatCurrencyAmount(refund.amountCents, currency),
        })
      );
    }
    if (
      settlement.kind === "open" &&
      isOwed(invoice) &&
      outstandingAmount < totalAmount
    ) {
      return t("outstandingAmount", {
        amount: formatCurrencyAmount(outstandingAmount, currency),
      });
    }
    return undefined;
  };
  const detail = balance();
  if (detail === undefined) {
    return share;
  }
  return (
    <span className="flex flex-col gap-1">
      <span>{share}</span>
      <span className="text-muted-foreground text-xs">{detail}</span>
    </span>
  );
};
