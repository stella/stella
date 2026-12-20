import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { WHOLE_DOCUMENT_WINDOW } from "@stll/legal-ast/document-window";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { amendmentsNotTracked } from "@/__fixtures__/statute-amendments";
import { fixtureWordingCheck } from "@/__fixtures__/wording-check";
import type { PublicStatute } from "@/features/statutes/queries/statutes";
import { toSafeId } from "@/lib/safe-id";

GlobalRegistrator.register({ url: "http://localhost:3000/law" });
const { act, cleanup, render } = await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { provisionHistoryOptions } =
  await import("@/features/statutes/queries/provision-history");
const { statuteOptions } = await import("@/features/statutes/queries/statutes");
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
  status: "current",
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
const renderHistory = (nextCursor: string | null) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(statuteOptions(DOCUMENT_ID).queryKey, STATUTE);
  client.setQueryData(
    provisionHistoryOptions({ anchor: ANCHOR, documentId: DOCUMENT_ID })
      .queryKey,
    { pages: [{ items: [], limit: 5, nextCursor }], pageParams: [null] },
  );
  return render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={en} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <ProvisionHistory anchorId={ANCHOR} documentId={DOCUMENT_ID} />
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
