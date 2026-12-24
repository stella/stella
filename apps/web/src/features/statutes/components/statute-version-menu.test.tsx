import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, test } from "bun:test";
import { IntlProvider } from "use-intl";

import { amendmentsNotTracked } from "@/__fixtures__/statute-amendments";
import { useStatuteVersionLabel } from "@/features/statutes/components/statute-version-menu";
import type { PublicStatuteVersion } from "@/features/statutes/queries/statutes";
import { FormattingProvider } from "@/i18n/formatting-context";
import messages from "@/i18n/langs/en.json";
import { toSafeId } from "@/lib/safe-id";

const VERSION: PublicStatuteVersion = {
  id: toSafeId<"legislationDocument">("00000000-0000-4000-8000-000000000001"),
  eli: "/eli/cz/sb/2024/998",
  slug: "998-2024-sb-synthetic-procedure-act",
  title: "998/2024 Sb., Synthetic procedure act",
  country: "CZE",
  language: "cs",
  documentType: "act",
  status: "current",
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
