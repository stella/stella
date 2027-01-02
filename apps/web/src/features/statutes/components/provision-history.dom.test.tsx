import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { legislationWindowEnd } from "@stll/api-contract/legislation-expression";
import { LEGISLATION_DOCUMENT_STATUSES } from "@stll/api-contract/legislation-status";
import { WHOLE_DOCUMENT_WINDOW } from "@stll/legal-ast/document-window";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { amendmentsNotTracked } from "@/__fixtures__/statute-amendments";
import { fixtureWordingCheck } from "@/__fixtures__/wording-check";
import type { ProvisionHistoryItem } from "@/features/statutes/queries/provision-history";
import type { PublicStatute } from "@/features/statutes/queries/statutes";
import { toSafeId } from "@/lib/safe-id";

GlobalRegistrator.register({ url: "http://localhost:3000/law" });
const { act, cleanup, render } = await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { renderToStaticMarkup } = await import("react-dom/server");
const { ineligibleExpressionLabelKey } =
  await import("@/features/statutes/statute-expression");
const { EM_DASH, formatValidityDate } =
  await import("@/lib/statutes/statute-format");
const { formatValidityRange } =
  await import("@/lib/statutes/statute-validity-range");
const { IntlProvider, useTranslations } = await import("use-intl");
const { FormattingProvider, useFormatter } =
  await import("@/i18n/formatting-context");
const { provisionHistoryOptions } =
  await import("@/features/statutes/queries/provision-history");
const { statuteOptions } = await import("@/features/statutes/queries/statutes");
const { WebReaderPresentationProvider } =
  await import("@/components/legal-reader/web-reader-presentation");
const { ProvisionHistory } = await import("./provision-history");
const en = (await import("@/i18n/langs/en.json")).default;

afterEach(async () => {
  await act(async () => cleanup());
});
afterAll(async () => unregisterDomEnvironment());

const ANCHOR = "par_240";
const DOCUMENT_ID = toSafeId<"legislationDocument">(
  "00000000-0000-4000-8000-000000000001",
);

const STATUTE: PublicStatute = {
  wordingCheck: fixtureWordingCheck(
    {
      expressionKind: "consolidation",
      windowDisposition: "effective",
      versionValidFrom: "2026-01-01",
      versionValidTo: null,
    },
    null,
  ),
  expressionKind: "consolidation",
  windowDisposition: "effective",
  windowDispositionBasis: null,
  allowsDerivedAi: true,
  citedBy: { status: "counting" },
  country: "CZE",
  createdAt: "2026-01-01T00:00:00.000Z",
  documentAst: {
    version: 1,
    source: {
      system: "synthetic",
      documentId: "act",
      webUrl: "",
      printUrl: "",
    },
    metadata: {
      caseNumber: null,
      ecli: null,
      court: null,
      decisionDate: null,
      decisionType: null,
      keywords: [],
      statutes: [],
    },
    blocks: [
      {
        id: "h240",
        anchorId: ANCHOR,
        type: "heading",
        level: 2,
        inlines: [{ type: "text", text: "§ 240" }],
        plainText: "§ 240",
      },
    ],
  },
  documentType: "act",
  documentUrl: null,
  documentWindow: WHOLE_DOCUMENT_WINDOW,
  effectiveDate: "2026-01-01",
  eli: "/eli/cz/sb/2024/998",
  fulltext: null,
  id: DOCUMENT_ID,
  language: "cs",
  pendingChanges: amendmentsNotTracked(),
  sections: null,
  slug: "998-2024-sb-synthetic-procedure-act",
  sourceUrl: null,
  claimCutoff: null,
  status: "current",
  statusDay: "2026-12-01",
  title: "998/2024 Sb., Synthetic procedure act",
  updatedAt: "2026-01-01T00:00:00.000Z",
  versionValidFrom: "2026-01-01",
  versionValidTo: null,
};

/**
 * The server drops the consolidations that lack the provision after it reads
 * a page, so a provision gone from the newest ones answers an empty first
 * page whose cursor reaches the older wordings.
 */
const renderHistory = (
  nextCursor: string | null,
  items: ProvisionHistoryItem[] = [],
) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(statuteOptions(DOCUMENT_ID).queryKey, STATUTE);
  client.setQueryData(
    provisionHistoryOptions({ anchor: ANCHOR, documentId: DOCUMENT_ID })
      .queryKey,
    { pages: [{ items, limit: 5, nextCursor }], pageParams: [null] },
  );
  return render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={en} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <WebReaderPresentationProvider>
            <ProvisionHistory anchorId={ANCHOR} documentId={DOCUMENT_ID} />
          </WebReaderPresentationProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
};

test.each([
  { nextCursor: "older", says: "the next page" },
  { nextCursor: null, says: "no wording" },
])(
  "an empty history page with cursor $nextCursor offers $says",
  ({ nextCursor }) => {
    const view = renderHistory(nextCursor);
    expect({
      empty: view.queryByText(en.statutes.provisionHistoryEmpty) !== null,
      // No wording read yet: no empty list for a screen reader to announce.
      list: view.queryByRole("list") !== null,
      next: view.queryByRole("button", { name: en.common.loadMore }) !== null,
    }).toEqual({
      empty: nextCursor === null,
      list: false,
      next: nextCursor !== null,
    });
  },
);

test("a version that may have lost the provision says what it lacks", () => {
  const view = renderHistory(null, [
    {
      ...STATUTE,
      documentId: DOCUMENT_ID,
      documentStatus: "current",
      status: "unavailable",
      otherGaps: [{ kind: "most-of-act", anchorId: "act" }],
    },
  ]);
  expect(view.getByRole("listitem").textContent).toContain(
    en.statutes.textGap.mostOfAct,
  );
});

// ProvisionHistory at 1f2518dd8b7, with the original window formatter.
const MainHistoryLabel = ({ item }: { item: ProvisionHistoryItem }) => {
  const t = useTranslations();
  const format = useFormatter();
  const validityRange = (
    window: Pick<
      Parameters<typeof formatValidityRange>[0],
      "expression" | "validFrom" | "end"
    >,
  ) =>
    formatValidityRange({
      ...window,
      format,
      endLabels: {
        open: t("statutes.openEnded"),
        "not-stated": t("statutes.endNotStated"),
        "stated-until": (date: string) => t("statutes.statedUntil", { date }),
        "force-unknown": (from: string) =>
          t("statutes.forceUnknownFrom", { from }),
      },
    });
  const versionLabel = (
    version: ProvisionHistoryItem,
    startKnown = true,
  ): string => {
    const ineligibleLabel = ineligibleExpressionLabelKey(version);
    const date =
      formatValidityDate(version.versionValidFrom, format) ?? EM_DASH;
    if (ineligibleLabel === null) {
      return startKnown
        ? t("statutes.inForceSince", { date })
        : t("statutes.inForceSinceAtLeast", { date });
    }
    return t("statutes.ineligibleVersion", {
      label: t(ineligibleLabel),
      range: validityRange({
        expression: version,
        validFrom: version.versionValidFrom,
        end: legislationWindowEnd(version),
      }),
    });
  };

  return versionLabel(item);
};
const mainLabel = (item: ProvisionHistoryItem) =>
  renderToStaticMarkup(
    <IntlProvider locale="en" messages={en} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <MainHistoryLabel item={item} />
      </FormattingProvider>
    </IntlProvider>,
  );

test.each(
  LEGISLATION_DOCUMENT_STATUSES.flatMap((previous) =>
    LEGISLATION_DOCUMENT_STATUSES.map((documentStatus) => ({
      previous,
      documentStatus,
    })),
  ),
)(
  "equal wordings from $previous to $documentStatus end with the newest member",
  ({ previous, documentStatus }) => {
    const version = {
      ...STATUTE,
      documentId: DOCUMENT_ID,
      documentStatus,
      status: "found" as const,
      wordingChange: "unchanged" as const,
      text: "§ 240",
      governingText: [],
    } satisfies ProvisionHistoryItem;
    for (const future of [true, false]) {
      const newer = {
        ...version,
        versionValidFrom: future ? "2999-01-01" : "2026-01-01",
      };
      const older = {
        ...version,
        documentId: toSafeId<"legislationDocument">(
          "00000000-0000-4000-8000-000000000002",
        ),
        documentStatus: previous,
        versionValidFrom: "2025-01-01",
        wordingChange: "added" as const,
      };
      for (const limited of [null, older, newer]) {
        const view = renderHistory(
          null,
          [newer, older].map((item) =>
            item === limited ? { ...item, claimCutoff: "2030-01-01" } : item,
          ),
        );
        expect(view.getByRole("listitem").textContent).toBe(
          limited === newer
            ? "from Jan 1, 2025, stated until Dec 31, 2029"
            : mainLabel(older),
        );
        view.unmount();
      }
    }
  },
);
