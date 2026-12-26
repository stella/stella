import { useId, useState } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { TruncatedText } from "@stll/ui/truncated-text";

import { formatCurrencyAmount } from "@/components/billing/format-currency";
import { DETAIL_ROW_LABEL_CLASS } from "@/routes/_protected.contacts/-components/detail-section.pending";
import { EditableRow } from "@/routes/_protected.contacts/-components/editable-row";
import { InfoRow } from "@/routes/_protected.contacts/-components/info-row";
import type { ContactData } from "@/routes/_protected.contacts/-components/types";
import { useCanEditContact } from "@/routes/_protected.contacts/-components/use-can-edit-contact";
import type { ContactRecord } from "@/routes/_protected.contacts/-components/use-contact-record";

/** The rate and its currency: one fact until pressed, then a field each. */
type RateView =
  { type: "fact" } | { type: "fields"; openedCurrency: string | null };

type HourlyRateRowsProps = {
  contact: ContactData;
  stands: ContactRecord["stands"];
};

/** The contact's hourly rate, read as one sentence and edited as two
 *  fields. */
export const HourlyRateRows = ({ contact, stands }: HourlyRateRowsProps) => {
  const t = useTranslations();
  const rateLabelId = useId();
  const rateId = useId();
  const { currency, defaultHourlyRate } = contact;
  const rate =
    defaultHourlyRate === null || !currency
      ? null
      : t("contacts.billing.ratePerHour", {
          amount: formatCurrencyAmount(defaultHourlyRate, currency),
        });
  // A contact without a rate opens on the fields, and they stay for whoever
  // is filling them in.
  const [view, setView] = useState<RateView>(
    rate === null ? { type: "fields", openedCurrency: null } : { type: "fact" },
  );
  const [draftProblem, setDraftProblem] = useState<string | null>(null);
  const canEdit = useCanEditContact();
  if (rate !== null && !canEdit) {
    return (
      <InfoRow label={t("contacts.fields.defaultHourlyRate")} value={rate} />
    );
  }
  if (rate !== null && view.type === "fact") {
    return (
      <div className="flex items-baseline gap-2">
        <span className={DETAIL_ROW_LABEL_CLASS} id={rateLabelId}>
          {t("contacts.fields.defaultHourlyRate")}
        </span>
        <Button
          aria-labelledby={`${rateLabelId} ${rateId}`}
          className="min-w-0 overflow-hidden"
          id={rateId}
          onClick={() => setView({ type: "fields", openedCurrency: currency })}
          variant="plain"
        >
          <TruncatedText className="hover:text-foreground cursor-text text-sm">
            {rate}
          </TruncatedText>
        </Button>
      </div>
    );
  }
  return (
    <>
      {stands("defaultHourlyRate") && (
        <EditableRow
          // A draft is typed in one currency's units; a currency change
          // remounts the row; its commit guard discards the old draft.
          key={`default-hourly-rate-${currency ?? "none"}`}
          contact={contact}
          field="defaultHourlyRate"
          label={t("contacts.fields.defaultHourlyRate")}
          onDraftChecked={setDraftProblem}
          startsEditing={
            view.type === "fields" &&
            view.openedCurrency !== null &&
            view.openedCurrency === currency
          }
        />
      )}
      {stands("currency") && (
        <EditableRow
          contact={contact}
          field="currency"
          label={t("common.currency")}
          value={currency}
        />
      )}
      {rate !== null && (
        <Button
          // Done with a rate that cannot be saved would lose what was typed.
          disabled={draftProblem !== null}
          disabledReason={draftProblem ?? undefined}
          onClick={() => setView({ type: "fact" })}
          size="xs"
          variant="ghost"
        >
          {t("common.done")}
        </Button>
      )}
    </>
  );
};
