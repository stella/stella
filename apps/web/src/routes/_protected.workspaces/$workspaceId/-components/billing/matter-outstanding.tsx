import { useTranslations } from "use-intl";

import {
  Accordion,
  AccordionItem,
  AccordionPanel,
  AccordionTrigger,
} from "@stll/ui/accordion";
import { DetailsGrid, DetailsItem } from "@stll/ui/details-grid";

import { formatCurrencyAmount } from "@/components/billing/format-currency";
import {
  MEDIUM_DATE,
  plainDateEpoch,
} from "@/components/billing/format-plain-date";
import { useFormatter } from "@/i18n/formatting-context";

import { BillingLead } from "./billing-page.pending";
import { matterOutstanding } from "./matter-outstanding.logic";

type OutstandingLeadProps = {
  invoices: Parameters<typeof matterOutstanding>[0];
  today: string;
  complete: boolean;
};

/** What the matter is still owed, whatever the filter leaves below. */
export const OutstandingLead = ({
  invoices,
  today,
  complete,
}: OutstandingLeadProps) => {
  const t = useTranslations("billing.invoices");
  const composer = useTranslations("billing.invoiceComposer");
  const format = useFormatter();
  const outstanding = matterOutstanding(invoices, { complete, today });
  if (outstanding.type === "unknown") {
    return null;
  }
  const { amounts, bands, dueToday, overdueAmounts, overdueCount, refunds } =
    outstanding;
  const formatAmounts = (entries: typeof amounts) =>
    format.list(
      entries.map(({ amountCents, currency }) =>
        formatCurrencyAmount(amountCents, currency),
      ),
    );
  const refundDue =
    refunds.length > 0
      ? t("payments.refundAmount", { amount: formatAmounts(refunds) })
      : undefined;
  return amounts.length === 0 ? (
    <BillingLead>{refundDue ?? t("nothingOutstanding")}</BillingLead>
  ) : (
    <div>
      <BillingLead detail={refundDue}>
        {t("payments.outstandingAmount", { amount: formatAmounts(amounts) })}
      </BillingLead>
      {dueToday.items.length > 0 && (
        <p className="text-sm">
          {composer("dueOn", {
            date: format.dateTime(plainDateEpoch(today), MEDIUM_DATE),
          })}{" "}
          ·{" "}
          <span className="tabular-nums">
            {formatAmounts(dueToday.amounts)}
          </span>
        </p>
      )}
      {overdueCount > 0 && (
        <Accordion>
          <AccordionItem value="overdue">
            <AccordionTrigger size="compact">
              {t("overdueCount", { count: overdueCount })} ·{" "}
              {formatAmounts(overdueAmounts)}
            </AccordionTrigger>
            <AccordionPanel size="compact">
              <DetailsGrid orientation="vertical">
                {bands.map(({ key, items, amounts: balances }) => (
                  <DetailsItem key={key} label={t(`overdueByAge.${key}`)}>
                    {t("overdueCount", { count: items.length })} ·{" "}
                    <span className="tabular-nums">
                      {formatAmounts(balances)}
                    </span>
                  </DetailsItem>
                ))}
              </DetailsGrid>
            </AccordionPanel>
          </AccordionItem>
        </Accordion>
      )}
    </div>
  );
};
