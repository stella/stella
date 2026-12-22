import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { expect, test } from "bun:test";
import { IntlProvider } from "use-intl";

import { PendingStatuteChanges } from "@/features/statutes/components/pending-statute-changes";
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

test("an act whose amendments were not read lists and claims nothing", () => {
  const html = renderWithIntl(
    <PendingStatuteChanges
      changes={{
        truncated: false,
        items: [],
        observedAt: null,
        coverage: { type: "not-tracked" },
      }}
    />,
  );

  expect(html).toBe("");
});

test("an empty list of a partly read act says it may be incomplete", () => {
  const html = renderWithIntl(
    <PendingStatuteChanges
      changes={{
        truncated: false,
        items: [],
        observedAt: "2026-10-16T10:00:00.000Z",
        coverage: {
          type: "partial",
          unlocatedRelations: 1,
          reason: "Publisher relation has no provision",
        },
      }}
    />,
  );

  expect(html).toContain(
    "The publisher data may not include every upcoming amendment.",
  );
});
