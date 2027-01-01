import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { IntlProvider, useTranslations } from "use-intl";

import { legislationWindowEnd } from "@stll/api-contract/legislation-expression";
import type { LegislationWindowEnd } from "@stll/api-contract/legislation-expression";
import { LEGISLATION_DOCUMENT_STATUSES } from "@stll/api-contract/legislation-status";
import { assertProperty } from "@stll/property-testing";

import { amendmentsNotTracked } from "@/__fixtures__/statute-amendments";
import { useStatuteVersionLabel } from "@/features/statutes/components/statute-version-menu";
import type { PublicStatuteVersion } from "@/features/statutes/queries/statutes";
import { isComingVersion } from "@/features/statutes/statute-expression";
import { FormattingProvider, useFormatter } from "@/i18n/formatting-context";
import messages from "@/i18n/langs/en.json";
import { toSafeId } from "@/lib/safe-id";
import { formatValidityDate } from "@/lib/statutes/statute-format";
import { formatValidityRange } from "@/lib/statutes/statute-validity-range";

const VERSION: PublicStatuteVersion = {
  id: toSafeId<"legislationDocument">("00000000-0000-4000-8000-000000000001"),
  eli: "/eli/cz/sb/2024/998",
  slug: "998-2024-sb-synthetic-procedure-act",
  title: "998/2024 Sb., Synthetic procedure act",
  country: "CZE",
  language: "cs",
  documentType: "act",
  claimCutoff: null,
  status: "current",
  statusDay: "2026-09-10",
  effectiveDate: null,
  versionValidFrom: null,
  versionValidTo: null,
  expressionKind: "consolidation",
  windowDisposition: "effective",
  windowDispositionBasis: null,
  wordingCheck: "date_unchecked",
  sourceUrl: null,
  documentUrl: null,
  isDefault: false,
  amendedBy: amendmentsNotTracked(),
  changes: null,
};

const VersionName = ({ version }: { version: PublicStatuteVersion }) =>
  useStatuteVersionLabel()(version);

const labelOf = (window: Partial<PublicStatuteVersion>) =>
  renderToStaticMarkup(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <VersionName version={{ ...VERSION, ...window }} />
      </FormattingProvider>
    </IntlProvider>,
  );

describe("how the menu names a version", () => {
  test("a coming version is named by the day it takes effect, one in force by its window", () => {
    expect(labelOf({ versionValidFrom: "2999-01-01" })).toBe(
      "In force from Jan 1, 2999",
    );
    expect(labelOf({ versionValidFrom: "2004-01-22" })).toBe(
      `Jan 22, 2004 – ${messages.statutes.openEnded}`,
    );
  });

  test.each([
    ["invalid-window", "2016-12-31", "Jan 1, 2017 – Dec 31, 2016"],
    ["invalid-window", "2017-01-01", "Jan 1, 2017 – Jan 1, 2017"],
    ["invalid-window", "2018-01-01", "Jan 1, 2017 – Dec 31, 2017"],
    ["never-in-force", "2018-01-01", "Jan 1, 2017 – Dec 31, 2017"],
    ["withdrawn", "2018-01-01", "Jan 1, 2017 – Dec 31, 2017"],
    ["effective", "2018-01-01", "Jan 1, 2017 – Dec 31, 2017"],
    ["effective", "2017-01-01", "Jan 1, 2017 – end date not stated"],
    ["effective", "2016-12-31", "Jan 1, 2017 – end date not stated"],
  ] as const)(
    "a window that is %s and ends on %s is named %s",
    (windowDisposition, versionValidTo, label) => {
      expect(
        labelOf({
          versionValidFrom: "2017-01-01",
          versionValidTo,
          windowDisposition,
        }),
      ).toBe(label);
    },
  );

  test.each([
    ["2004-01-22", "Jan 22, 2004"],
    ["2999-01-01", "Jan 1, 2999"],
  ])(
    "a version from %s that ended on no stated day is named so",
    (versionValidFrom, day) => {
      expect(
        labelOf({
          versionValidFrom,
          windowDisposition: "invalid-window",
          windowDispositionBasis: "missing-end",
        }),
      ).toBe(`${day} – ${messages.statutes.endNotStated}`);
    },
  );
});

// use-statute-window-format.ts at 1f2518dd8b7.
type StatuteWindow = { validFrom: string | null; end: LegislationWindowEnd };

/** How a version's window is written, in the reader's language. */
const useStatuteWindowFormat = () => {
  const t = useTranslations();
  const format = useFormatter();
  const endLabels = {
    open: t("statutes.openEnded"),
    "not-stated": t("statutes.endNotStated"),
    "stated-until": (date: string) => t("statutes.statedUntil", { date }),
    "force-unknown": (from: string) => t("statutes.forceUnknownFrom", { from }),
  };
  return {
    validityRange: (window: StatuteWindow): string =>
      formatValidityRange({
        ...window,
        expression: VERSION,
        endLabels,
        format,
      }),
  };
};

// statute-version-menu.tsx at 1f2518dd8b7. Keep this copy independent of the menu under test.
const useMainStatuteVersionLabel = () => {
  const t = useTranslations();
  const format = useFormatter();
  const { validityRange } = useStatuteWindowFormat();
  return (version: PublicStatuteVersion): string => {
    const end = legislationWindowEnd(version);
    const futureDate =
      end.type === "open" && isComingVersion(version)
        ? formatValidityDate(version.versionValidFrom, format)
        : null;
    // An open end reads "until now", which a version not yet in force has
    // not reached: it is dated by the day it takes effect instead.
    return futureDate === null
      ? validityRange({ validFrom: version.versionValidFrom, end })
      : t("lawHome.inForceFrom", { date: futureDate });
  };
};

const MainName = ({ version }: { version: PublicStatuteVersion }) =>
  useMainStatuteVersionLabel()(version);
const day = fc.constantFrom(null, "2001-01-01", "2020-03-15", "2999-01-01");
const versionWindow = fc.record({
  status: fc.constantFrom(...LEGISLATION_DOCUMENT_STATUSES),
  versionValidFrom: day,
  versionValidTo: day,
  isDefault: fc.boolean(),
});

test("stated version labels match the original menu on every kind of window", async () => {
  await assertProperty(
    "stated version labels match the original menu on every kind of window",
    fc.property(versionWindow, (window) => {
      const expected = renderToStaticMarkup(
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <MainName version={{ ...VERSION, ...window }} />
          </FormattingProvider>
        </IntlProvider>,
      );
      expect(labelOf(window)).toBe(expected);
    }),
  );
});

test("a stated limit names its exact day across past and future versions", async () => {
  await assertProperty(
    "a stated limit names its exact day across past and future versions",
    fc.property(versionWindow, (window) => {
      const label = labelOf({ ...window, claimCutoff: "2027-01-01" });
      if (window.versionValidTo !== null) {
        expect(label).toBe(labelOf(window));
        return;
      }
      if (window.versionValidFrom === "2999-01-01") {
        // A version that opens after the limit has no day the claim covers.
        expect(label).toBe("not known if in force from Jan 1, 2999");
        return;
      }
      expect(label).toContain("stated until Dec 31, 2026");
      expect(label).not.toMatch(/in force|present/iu);
    }),
  );
});
