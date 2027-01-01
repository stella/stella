import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, test } from "bun:test";
import { IntlProvider } from "use-intl";

import { StatuteIneligibleVersionNotice } from "@/features/statutes/components/statute-expression-notice";
import { StatuteValidityIndicator } from "@/features/statutes/components/statute-validity-indicator";
import { FormattingProvider } from "@/i18n/formatting-context";
import messages from "@/i18n/langs/en.json";

const renderWithIntl = (children: ReactNode) =>
  renderToStaticMarkup(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        {children}
      </FormattingProvider>
    </IntlProvider>,
  );

const EFFECTIVE = {
  claimCutoff: null,
  expressionKind: "consolidation",
  windowDisposition: "effective",
  windowDispositionBasis: null,
} as const;

describe("statute validity indicator", () => {
  test("a version that cannot apply is named for what it is, never drawn as in force", () => {
    const markup = renderWithIntl(
      <StatuteValidityIndicator
        expression={{
          claimCutoff: null,
          expressionKind: "consolidation",
          windowDisposition: "invalid-window",
          windowDispositionBasis: "reversed",
        }}
        status="current"
        statusDay="2026-12-01"
        validFrom="2022-01-01"
        validTo="2021-12-31"
      />,
    );

    expect(markup).toContain(messages.statutes.expression.invalidWindow);
    expect(markup).not.toContain(messages.statutes.status.current);
    expect(markup).not.toContain("bg-success");
    expect(markup).toContain("Dates stated by the publisher:");
  });

  // The end is stored as the first day outside the window, whatever the
  // publisher prints, so each row states the last day it closes on.
  const STORED_WINDOWS = [
    ["CZ", "2017-01-01", "2018-01-01", "Jan 1, 2017 – Dec 31, 2017"],
    ["SK", "2019-07-01", "2020-03-01", "Jul 1, 2019 – Feb 29, 2020"],
    ["HU", "2024-01-01", "2025-04-01", "Jan 1, 2024 – Mar 31, 2025"],
    ["AT", "2026-12-31", "2027-01-01", "Dec 31, 2026 – Dec 31, 2026"],
  ] as const;
  // 52/1953 is stored with no covered day; the second window runs backwards.
  const NO_COVERED_DAY = [
    ["empty", "1953-06-30", "1953-06-30", "Jun 30, 1953 – Jun 30, 1953"],
    ["reversed", "1953-06-30", "1953-06-29", "Jun 30, 1953 – Jun 29, 1953"],
  ] as const;
  const INELIGIBLE = [
    { windowDisposition: "withdrawn" },
    { windowDisposition: "invalid-window" },
    { windowDisposition: "never-in-force" },
    { expressionKind: "promulgated" },
  ] as const;

  test.each(
    INELIGIBLE.flatMap((kind) =>
      [...STORED_WINDOWS, ...NO_COVERED_DAY].map(
        (window) => [kind, ...window] as const,
      ),
    ),
  )(
    "%p, %s from %s to %s: label and notice both show %s",
    (kind, _case, versionValidFrom, versionValidTo, range) => {
      const expression = { ...EFFECTIVE, ...kind };
      const dates = `Dates stated by the publisher: ${range}<`;
      expect(
        renderWithIntl(
          <StatuteValidityIndicator
            expression={expression}
            status="historical"
            statusDay="2026-12-01"
            validFrom={versionValidFrom}
            validTo={versionValidTo}
          />,
        ),
      ).toContain(dates);
      expect(
        renderWithIntl(
          <StatuteIneligibleVersionNotice
            version={{ ...expression, versionValidFrom, versionValidTo }}
          />,
        ),
      ).toContain(dates);
    },
  );

  test.each(STORED_WINDOWS)(
    "effective, %s from %s to %s: the label shows %s",
    (_case, validFrom, validTo, range) => {
      expect(
        renderWithIntl(
          <StatuteValidityIndicator
            expression={EFFECTIVE}
            status="historical"
            statusDay="2026-12-01"
            validFrom={validFrom}
            validTo={validTo}
          />,
        ),
      ).toContain(`>${range}<`);
    },
  );

  test.each(NO_COVERED_DAY)(
    "effective, %s from %s to %s: the label names no last day and no notice stands beside it",
    (_case, versionValidFrom, versionValidTo) => {
      const label = renderWithIntl(
        <StatuteValidityIndicator
          expression={EFFECTIVE}
          status="historical"
          statusDay="2026-12-01"
          validFrom={versionValidFrom}
          validTo={versionValidTo}
        />,
      );
      expect(label).toContain(
        `>Jun 30, 1953 – ${messages.statutes.endNotStated}<`,
      );
      expect(
        renderWithIntl(
          <StatuteIneligibleVersionNotice
            version={{ ...EFFECTIVE, versionValidFrom, versionValidTo }}
          />,
        ),
      ).toBe("");
    },
  );

  test.each(["2004-01-22", "2999-01-01"])(
    "a version from %s that ended on no stated day is neither present nor coming",
    (validFrom) => {
      const markup = renderWithIntl(
        <StatuteValidityIndicator
          expression={{
            claimCutoff: null,
            expressionKind: "consolidation",
            windowDisposition: "invalid-window",
            windowDispositionBasis: "missing-end",
          }}
          status="current"
          statusDay="2026-12-01"
          validFrom={validFrom}
          validTo={null}
        />,
      );

      expect(markup).toContain(`– ${messages.statutes.endNotStated}`);
      expect(markup).not.toContain(messages.statutes.openEnded);
      expect(markup).not.toContain(messages.statutes.status.future);
      expect(markup).not.toContain("bg-info");
      expect(markup).not.toContain("bg-success");
    },
  );

  test("current text is explicit and carries the success dot", () => {
    const markup = renderWithIntl(
      <StatuteValidityIndicator
        expression={EFFECTIVE}
        status="current"
        statusDay="2026-12-01"
        validFrom="2021-10-01"
        validTo={null}
      />,
    );

    expect(markup).toContain(messages.statutes.status.current);
    expect(markup).toContain("bg-success");
    expect(markup).toContain("Oct 1, 2021");
  });

  test("superseded text is explicit and carries the warning dot", () => {
    const markup = renderWithIntl(
      <StatuteValidityIndicator
        expression={EFFECTIVE}
        status="historical"
        statusDay="2026-12-01"
        validFrom="1999-01-01"
        validTo="2021-10-01"
      />,
    );

    expect(markup).toContain(messages.statutes.status.historical);
    expect(markup).toContain("bg-warning");
    expect(markup).toContain("Sep 30, 2021");
  });

  test("future text carries its own informational dot", () => {
    const markup = renderWithIntl(
      <StatuteValidityIndicator
        expression={EFFECTIVE}
        status="historical"
        statusDay="2026-12-01"
        validFrom="2999-01-01"
        validTo={null}
      />,
    );

    expect(markup).toContain(messages.statutes.status.future);
    expect(markup).toContain("bg-info");
  });
});
