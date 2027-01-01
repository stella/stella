import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
const { cleanup, fireEvent, render } = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { MessagePage } = await import("./message-page");
const { PageMain } = await import("./page-main");

afterEach(cleanup);
afterAll(unregisterDomEnvironment);

const show = (page: ReactNode) =>
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      {page}
    </IntlProvider>,
  );

const REFERENCE = "ERR-7K2M";
const MAIN = "Main";
const QUIET = "Quiet";
const page = (
  <MessagePage
    actions={
      <>
        <button type="button">{MAIN}</button>
        <button type="button">{QUIET}</button>
      </>
    }
    description="One line."
    details={<span>{REFERENCE}</span>}
    title="What happened"
  />
);

test("the logo shows only where no frame around the page has one", () => {
  const alone = show(<PageMain>{page}</PageMain>);
  expect(alone.container.querySelectorAll("svg[viewBox]")).toHaveLength(2);
  alone.unmount();

  // The chevron of the details is the one drawing left.
  const framed = show(page);
  expect(framed.container.querySelectorAll("svg[viewBox]")).toHaveLength(1);
});

test("the title leads, the main button comes first and the details open last", () => {
  const view = show(page);
  expect(view.getByRole("heading", { level: 1 }).textContent).toBe(
    "What happened",
  );
  const label = view.getByText(messages.common.details);
  const disclosure = label.closest("details");
  expect(label.closest("summary")).not.toBeNull();
  expect(
    [...view.container.querySelectorAll("button, summary")].map(
      ({ textContent }) => textContent,
    ),
  ).toEqual([MAIN, QUIET, messages.common.details]);
  // The reference stays in the document for find-in-page while closed.
  expect(view.getByText(REFERENCE).closest("details")).toBe(disclosure);
  expect(disclosure?.open).toBe(false);
  fireEvent.click(label);
  expect(disclosure?.open).toBe(true);
  fireEvent.click(label);
  expect(disclosure?.open).toBe(false);
});

test("a message without details has none to open", () => {
  const view = show(
    <MessagePage actions={null} description="One line." title="Title" />,
  );
  expect(view.queryByText(messages.common.details)).toBeNull();
});
