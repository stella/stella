import type { ComponentProps, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, test } from "bun:test";
import { IntlProvider } from "use-intl";

import {
  LEGISLATION_EXPRESSION_KINDS,
  LEGISLATION_WINDOW_DISPOSITIONS,
} from "@stll/api-contract/legislation-expression";

import {
  StatuteIneligibleVersionNotice,
  StatuteWindowGapNotice,
} from "@/features/statutes/components/statute-expression-notice";
import { FormattingProvider } from "@/i18n/formatting-context";
import en from "@/i18n/langs/en.json";
import hu from "@/i18n/langs/hu.json";

const LOCALES = { en, hu } as const;

type NoticeOptions = {
  locale?: keyof typeof LOCALES;
  version: ComponentProps<typeof StatuteIneligibleVersionNotice>["version"];
};

const render = ({
  children,
  locale = "en",
}: {
  children: ReactNode;
  locale?: keyof typeof LOCALES;
}) =>
  renderToStaticMarkup(
    <IntlProvider locale={locale} messages={LOCALES[locale]} timeZone="UTC">
      <FormattingProvider locale={locale} timeZone="UTC">
        {children}
      </FormattingProvider>
    </IntlProvider>,
  );

const renderNotice = ({ locale = "en", version }: NoticeOptions) =>
  render({
    children: <StatuteIneligibleVersionNotice version={version} />,
    locale,
  });

const PROMULGATED = {
  expressionKind: "promulgated",
  windowDisposition: "effective",
  windowDispositionBasis: null,
  claimCutoff: null,
  versionValidFrom: "2015-01-01",
  versionValidTo: null,
} as const;
/** The part of the notice that holds whether or not the date is known. */
const CAUTION = "may differ from the law in force";

describe("statute expression notice", () => {
  test("a promulgated wording says what it is and what it leaves out, with or without a date", () => {
    const markup = renderNotice({ version: PROMULGATED });

    expect(markup).toContain('role="note"');
    expect(markup).toContain(en.statutes.expression.promulgated);
    expect(markup).toContain("Original wording as published.");
    expect(markup).toContain("does not show later amendments or repeal");
    expect(markup).toContain(CAUTION);
    // The window may open on the first day in force, so its start is never
    // given as the day of publication.
    expect(markup).not.toContain("2015");
    // An open window beside the text would read as a period in force.
    expect(markup).not.toContain(en.statutes.openEnded);
    expect(
      renderNotice({ version: { ...PROMULGATED, versionValidFrom: null } }),
    ).toBe(markup);
  });

  test("an end the publisher stated for a promulgated wording stays visible", () => {
    const markup = renderNotice({
      version: { ...PROMULGATED, versionValidTo: "2019-07-01" },
    });

    expect(markup).toContain(CAUTION);
    expect(markup).toContain(
      "Dates stated by the publisher: Jan 1, 2015 – Jun 30, 2019",
    );
  });

  test.each(["2004-01-22", "2999-01-01"])(
    "a wording from %s that ended on no stated day never reads as running on",
    (versionValidFrom) => {
      const missingEnd = {
        versionValidFrom,
        versionValidTo: null,
        claimCutoff: null,
      };
      const notice = renderNotice({
        version: {
          ...missingEnd,
          expressionKind: "consolidation",
          windowDisposition: "invalid-window",
          windowDispositionBasis: "missing-end",
        },
      });
      const gap = render({
        children: (
          <StatuteWindowGapNotice
            versions={[
              {
                ...missingEnd,
                id: "version",
                language: "it",
                basis: "missing-end",
              },
            ]}
          />
        ),
      });
      for (const markup of [notice, gap]) {
        expect(markup).toContain(`– ${en.statutes.endNotStated}`);
        expect(markup).not.toContain(en.statutes.openEnded);
      }
      expect(notice).toContain(en.statutes.expression.invalidWindow);
    },
  );

  test("a reader of another locale gets the notice in that locale", () => {
    const markup = renderNotice({ locale: "hu", version: PROMULGATED });

    expect(markup).toContain("Eredeti szöveg, ahogyan kihirdették.");
    expect(markup).not.toContain("2015");
    expect(markup).toContain("eltérhet a hatályos jogtól");
  });

  test("exactly the promulgated wordings carry the caution, and an effective consolidation carries no notice", () => {
    for (const expressionKind of LEGISLATION_EXPRESSION_KINDS) {
      for (const windowDisposition of LEGISLATION_WINDOW_DISPOSITIONS) {
        const markup = renderNotice({
          version: { ...PROMULGATED, expressionKind, windowDisposition },
        });
        expect({
          expressionKind,
          windowDisposition,
          caution: markup.includes(CAUTION),
          empty: markup === "",
        }).toEqual({
          expressionKind,
          windowDisposition,
          caution: expressionKind === "promulgated",
          empty:
            expressionKind !== "promulgated" &&
            windowDisposition === "effective",
        });
      }
    }
  });
});
