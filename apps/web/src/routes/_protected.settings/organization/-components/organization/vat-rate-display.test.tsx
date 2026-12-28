import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, test } from "bun:test";
import { IntlProvider } from "use-intl";

import { FormattingProvider } from "@/i18n/formatting-context";
import ar from "@/i18n/langs/ar.json";
import en from "@/i18n/langs/en.json";
import { APIError } from "@/lib/errors/api";
import type { VatRate } from "@/lib/organization/vat-rates";
import {
  VatRatePercentage,
  VatRatePeriod,
  vatRatePeriod,
  VatRateRefusal,
} from "@/routes/_protected.settings/organization/-components/organization/vat-rate-display";

const LOCALES = [
  { locale: "en", messages: en },
  { locale: "ar", messages: ar },
] as const;

const PERIOD = {
  validFrom: "2030-02-01",
  validTo: "2030-03-01",
} as const satisfies Pick<VatRate, "validFrom" | "validTo">;

describe("VAT rate display", () => {
  for (const { locale, messages } of LOCALES) {
    test(`shows fractional percentage precision in ${locale}`, () => {
      const markup = renderToStaticMarkup(
        <IntlProvider locale={locale} messages={messages} timeZone="UTC">
          <FormattingProvider locale={locale} timeZone="UTC">
            <VatRatePercentage rateBps={2125} />
          </FormattingProvider>
        </IntlProvider>,
      );
      const expected = new Intl.NumberFormat(locale, {
        style: "percent",
        maximumFractionDigits: 2,
      }).format(0.2125);
      expect(markup).toBe(`<span class="tabular-nums">${expected}</span>`);
    });

    test(`translates overlap and keeps server failures private in ${locale}`, () => {
      for (const status of [409, 500]) {
        const markup = renderToStaticMarkup(
          <IntlProvider locale={locale} messages={messages} timeZone="UTC">
            <FormattingProvider locale={locale} timeZone="UTC">
              <VatRateRefusal
                error={
                  new APIError({
                    status,
                    message: "private-server-details",
                    rawMessage: "private-raw-response",
                  })
                }
              />
            </FormattingProvider>
          </IntlProvider>,
        );
        expect(markup).toContain('role="alert"');
        expect(markup).toContain(
          renderToStaticMarkup(
            status === 409
              ? messages.billing.vatRates.overlap
              : messages.errors.actionFailed,
          ),
        );
        expect(markup).not.toContain("private-server-details");
        expect(markup).not.toContain("private-raw-response");
      }
    });
  }

  test("validity starts inclusively and ends exclusively", () => {
    const cases = [
      { date: "2030-01-31", type: "future" },
      { date: PERIOD.validFrom, type: "ending" },
      { date: "2030-02-28", type: "ending" },
      { date: PERIOD.validTo, type: "past" },
      { date: "2030-03-02", type: "past" },
    ] as const;
    for (const { date, type } of cases) {
      expect(vatRatePeriod({ rate: PERIOD, date }).type).toBe(type);
    }
    const openPeriod = {
      validFrom: PERIOD.validFrom,
      validTo: null,
    } as const satisfies Pick<VatRate, "validFrom" | "validTo">;
    expect(vatRatePeriod({ rate: openPeriod, date: "2099-12-31" }).type).toBe(
      "current",
    );
    expect(vatRatePeriod({ rate: openPeriod, date: "2030-01-31" }).type).toBe(
      "future",
    );
  });

  test("says when a rate applies, in calendar days, west of UTC", () => {
    const sentence = (date: string) =>
      renderToStaticMarkup(
        <IntlProvider locale="en" messages={en} timeZone="America/Los_Angeles">
          <FormattingProvider locale="en" timeZone="America/Los_Angeles">
            <VatRatePeriod date={date} rate={PERIOD} />
          </FormattingProvider>
        </IntlProvider>,
      );
    expect(sentence("2030-01-31")).toBe("Starts on Feb 1, 2030");
    expect(sentence("2030-02-10")).toBe(
      "In use from Feb 1, 2030, no longer from Mar 1, 2030",
    );
    expect(sentence("2030-03-01")).toBe("Not used since Mar 1, 2030");
  });
});
