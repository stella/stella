import { render } from "@testing-library/react";
import { expect, test } from "bun:test";
import { IntlProvider } from "use-intl";

import { noDecisionReviewFound } from "@stll/api-contract/case-law-reviews";

import { appLocale } from "../shared/locale";
import { CitationList } from "./app";
import { createGraph } from "./model";
import type { CitationPage } from "./parse";

const emptyPage = {
  tracking: "partly_tracked",
  linkedOnlyByEcli: [],
  doctrineAvailability: "unavailable",
  appealReviews: noDecisionReviewFound(),
  decisionId: "synthetic-subject",
  direction: "cites",
  nextCursor: null,
  citations: [],
} satisfies CitationPage;

test("only a terminal filter miss shows an empty citation message", () => {
  const locale = appLocale("en");
  const list = (page: CitationPage) => (
    <IntlProvider locale={locale.formattingLocale} messages={locale.messages}>
      <CitationList model={createGraph(page)} busy={false} />
    </IntlProvider>
  );
  const ui = render(list(emptyPage));
  expect(ui.container.textContent).toBe("");
  const filtered = { ...emptyPage, passageQuery: "damages" };
  ui.rerender(list({ ...filtered, nextCursor: "more" }));
  expect(ui.container.textContent).toBe("");
  ui.rerender(list(filtered));
  expect(ui.container.textContent).toBe(locale.t("noResults"));
});
