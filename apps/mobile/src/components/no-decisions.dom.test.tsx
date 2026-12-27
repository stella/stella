import type { ReactNode } from "react";

import { afterAll, expect, mock, test } from "bun:test";

import { SEARCH_PAGE_END } from "@stll/api-contract/search";
import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

registerDomEnvironment({ url: "http://localhost:3000/" });

const Shown = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
void mock.module("react-native", () => ({
  Platform: {
    OS: "ios",
    select: (values: Record<string, unknown>) => values["ios"],
  },
  StyleSheet: { create: (styles: unknown) => styles },
  Text: Shown,
  View: Shown,
}));

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { IntlProvider } = await import("use-intl");
const { NoDecisions } = await import("@/components/no-decisions");
const { default: messages } = await import("@/i18n/langs/en.json");

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

afterAll(async () => {
  await unregisterDomEnvironment();
});

test.each([
  { query: "", says: messages.law.emptyTitle },
  {
    query: "rent",
    says: `${messages.law.noResults}${messages.law.noResultsHint}`,
  },
])('an empty list for "$query" says $says', async ({ query, says }) => {
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <NoDecisions end={SEARCH_PAGE_END.COMPLETE} query={query} />
      </IntlProvider>,
    );
  });
  expect(container.textContent).toBe(says);
  await act(async () => {
    root.unmount();
  });
});
