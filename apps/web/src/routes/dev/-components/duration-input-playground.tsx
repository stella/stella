import { Suspense, use, useState } from "react";

import { IntlProvider } from "use-intl";

import { getUiLocaleDirection, UI_LOCALES } from "@stll/locales";
import { Heading } from "@stll/ui/heading";

import {
  DateAndDurationRow,
  DurationInput,
} from "@/components/billing/duration-input";
import { FormattingProvider } from "@/i18n/formatting-context";
import { loadLocaleMessages } from "@/i18n/i18n-store";

// The widest text a stored duration opens with.
const WIDEST_MINUTES = 45 * 60 + 45;

const loadBench = async () =>
  await Promise.all(
    UI_LOCALES.map(async (locale) => ({
      locale,
      messages: await loadLocaleMessages(locale),
    })),
  );

/** The duration field of the time entry form in every language, in a box as
 *  wide as the form's dialog, and on a phone as the narrowest phone. */
export const DurationInputPlayground = () => {
  const [bench] = useState(loadBench);
  return (
    <Suspense fallback={null}>
      <DurationBench bench={bench} />
    </Suspense>
  );
};

const DurationBench = ({ bench }: { bench: ReturnType<typeof loadBench> }) =>
  use(bench).map(({ locale, messages }) => (
    <IntlProvider
      key={locale}
      locale={locale}
      messages={messages}
      timeZone="UTC"
    >
      <FormattingProvider locale={locale} timeZone="UTC">
        <section
          className="w-lg border px-6 max-sm:w-80"
          data-playground-section={`duration-input:${locale}`}
          dir={getUiLocaleDirection(locale)}
          lang={locale}
        >
          <DateAndDurationRow>
            <Heading id={`duration-${locale}`} level={2} variant="note">
              {locale}
            </Heading>
            <DurationInput
              id={`duration-input-${locale}`}
              onChange={() => undefined}
              storedMinutes={WIDEST_MINUTES}
              text={null}
              value={WIDEST_MINUTES}
            />
          </DateAndDurationRow>
        </section>
      </FormattingProvider>
    </IntlProvider>
  ));
