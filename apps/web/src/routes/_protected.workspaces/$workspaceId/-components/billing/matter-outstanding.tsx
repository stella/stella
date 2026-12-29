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
  const {
    amounts,
    bands,
    dueToday,
    dueLater,
    withoutDueDate,
    overdueAmounts,
    overdueCount,
    refunds,
  } = outstanding;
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
      {[
        {
          key: "today",
          group: dueToday,
          label: composer("dueOn", {
            date: format.dateTime(plainDateEpoch(today), MEDIUM_DATE),
          }),
        },
        { key: "later", group: dueLater, label: t("dueLater") },
        { key: "undated", group: withoutDueDate, label: t("withoutDueDate") },
      ].map(
        ({ key, group, label }) =>
          group.items.length > 0 && (
            <p key={key} className="text-sm">
              {label} ·{" "}
              <span className="tabular-nums">
                {formatAmounts(group.amounts)}
              </span>
            </p>
          ),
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
