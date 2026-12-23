import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register();
const { cleanup, fireEvent, render, screen } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { DocumentCitations } = await import("./document-citations");

afterEach(cleanup);
afterAll(unregisterDomEnvironment);

test("only resolved public authorities link to a reader, retaining repeated mentions", () => {
  const occurrence = {
    rawText: "ECLI:EU:C:2020:559",
    page: 3,
    resolution: "resolved" as const,
    readerPath: "/law/eu/cases/court/case",
  };
  render(
    <IntlProvider locale="en" messages={messages}>
      <FormattingProvider locale="en" timeZone="UTC">
        <DocumentCitations
          hasMore
          citations={[
            { ...occurrence, ordinal: 0 },
            { ...occurrence, ordinal: 1, page: 5 },
            {
              ...occurrence,
              ordinal: 2,
              resolution: "ambiguous",
              readerPath: null,
            },
            {
              ...occurrence,
              ordinal: 3,
              resolution: "unresolved",
              readerPath: null,
            },
            { ...occurrence, ordinal: 4, readerPath: "https://example.org" },
          ]}
        />
      </FormattingProvider>
    </IntlProvider>,
  );
  fireEvent.click(screen.getByText("Citations (5+)"));
  expect(
    screen.getAllByRole("link").map((link) => link.getAttribute("href")),
  ).toEqual([occurrence.readerPath, occurrence.readerPath]);
  expect(screen.getByText("Page 5")).toBeTruthy();
  expect(screen.getByText("Several possible matches")).toBeTruthy();
  expect(screen.getAllByText("Unresolved reference")).toHaveLength(2);
});
