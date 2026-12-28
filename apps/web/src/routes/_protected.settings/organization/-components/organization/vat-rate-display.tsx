import { panic } from "better-result";
import { useTranslations } from "use-intl";

import {
  MEDIUM_DATE,
  plainDateEpoch,
} from "@/components/billing/format-plain-date";
import { useFormatter } from "@/i18n/formatting-context";
import { APIError } from "@/lib/errors/api";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import type { VatRate } from "@/lib/organization/vat-rates";

const BASIS_POINTS_PER_UNIT = 10_000;

export const VatRatePercentage = ({ rateBps }: { rateBps: number }) => {
  const format = useFormatter();
  return (
    <span className="tabular-nums">
      {format.number(rateBps / BASIS_POINTS_PER_UNIT, {
        style: "percent",
        maximumFractionDigits: 2,
      })}
    </span>
  );
};

type VatRatePeriodOptions = {
  rate: Pick<VatRate, "validFrom" | "validTo">;
  date: string;
};

/** Where a day falls in a rate's validity, whose last day is excluded. */
export const vatRatePeriod = ({ rate, date }: VatRatePeriodOptions) => {
  if (date < rate.validFrom) {
    return { type: "future", from: rate.validFrom } as const;
  }
  if (rate.validTo === null) {
    return { type: "current", from: rate.validFrom } as const;
  }
  if (date >= rate.validTo) {
    return { type: "past", to: rate.validTo } as const;
  }
  return { type: "ending", from: rate.validFrom, to: rate.validTo } as const;
};

/** Says in a sentence when a rate applies, seen from the given day. */
export const VatRatePeriod = (options: VatRatePeriodOptions) => {
  const t = useTranslations();
  const format = useFormatter();
  const day = (date: string) =>
    format.dateTime(plainDateEpoch(date), MEDIUM_DATE);
  const period = vatRatePeriod(options);
  switch (period.type) {
    case "current":
      return t("billing.vatRates.period.current", { from: day(period.from) });
    case "ending":
      return t("billing.vatRates.period.ending", {
        from: day(period.from),
        to: day(period.to),
      });
    case "future":
      return t("billing.vatRates.period.future", { from: day(period.from) });
    case "past":
      return t("billing.vatRates.period.past", { to: day(period.to) });
    default:
      period satisfies never;
      return panic("Unexpected VAT rate period");
  }
};

export const VatRateRefusal = ({ error }: { error: unknown }) => {
  const t = useTranslations();
  return (
    <p role="alert" className="text-destructive text-sm">
      {APIError.is(error) && error.status === 409
        ? t("billing.vatRates.overlap")
        : userErrorFromThrown(error, t("errors.actionFailed"))}
    </p>
  );
};
