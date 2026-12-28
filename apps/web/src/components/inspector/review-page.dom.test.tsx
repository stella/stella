import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register();

const { cleanup, fireEvent, render } = await import("@testing-library/react");
const { ReviewHead, ReviewPage, ReviewSteps } =
  await import("./review-checklist");
const { IntlProvider } = await import("use-intl");
const messages = (await import("@/i18n/langs/en.json")).default;
const { common, inspector } = messages;

const wrapper = ({ children }: { children: ReactNode }) => (
  <IntlProvider locale="en" messages={messages} timeZone="UTC">
    {children}
  </IntlProvider>
);

afterEach(cleanup);
afterAll(async () => {
  await unregisterDomEnvironment();
});

test("the bar starts with the way back and ends with the main button", () => {
  let wentBack = 0;
  const view = render(
    <ReviewPage
      main={<button type="button">{inspector.review.start.check}</button>}
      onBack={() => {
        wentBack += 1;
      }}
      others={<button type="button">{common.close}</button>}
      place={<span data-testid="place">{1}</span>}
    >
      <p />
    </ReviewPage>,
    { wrapper },
  );
  const bar = view.getByTestId("place").parentElement?.parentElement;
  expect(bar?.textContent).toBe(
    `${common.back}1${common.close}${inspector.review.start.check}`,
  );
  const back = view.getByRole("button", { name: common.back });
  expect(back.querySelector("svg")).not.toBeNull();
  fireEvent.click(back);
  expect(wentBack).toBe(1);
});

test("a step nothing came before has no way back", () => {
  const view = render(
    <ReviewPage>
      <p />
    </ReviewPage>,
    { wrapper },
  );
  expect(view.queryByRole("button", { name: common.back })).toBeNull();
});

const step = (name: string) => (
  <ReviewSteps>
    <ReviewPage key={name} main={<button type="button">{common.back}</button>}>
      <ReviewHead title={name} />
    </ReviewPage>
  </ReviewSteps>
);

test("a step left with the keyboard hands the focus to the next one's title", () => {
  const view = render(step("start"), { wrapper });
  view.getByRole("button").focus();
  view.rerender(step("result"));
  expect(document.activeElement).toBe(
    view.getByRole("heading", { name: "result" }),
  );
});

test("a step that comes while the focus is elsewhere leaves it there", () => {
  const view = render(step("start"), { wrapper });
  view.rerender(step("result"));
  expect(document.activeElement).toBe(document.body);
});

test("moving through one step's content keeps the pressed button focused", () => {
  const page = (contentKey: string) => (
    <ReviewSteps>
      <ReviewPage
        contentKey={contentKey}
        main={<button type="button">{common.next}</button>}
      >
        <ReviewHead title={contentKey} />
      </ReviewPage>
    </ReviewSteps>
  );
  const view = render(page("first"), { wrapper });
  const next = view.getByRole("button");
  next.focus();
  view.rerender(page("second"));
  expect(document.activeElement).toBe(next);
});

test("content that brings other buttons gives a lost focus its title", () => {
  const page = (contentKey: string) => (
    <ReviewSteps>
      <ReviewPage
        contentKey={contentKey}
        main={
          <button key={contentKey} type="button">
            {common.next}
          </button>
        }
      >
        <ReviewHead title={contentKey} />
      </ReviewPage>
    </ReviewSteps>
  );
  const view = render(page("first"), { wrapper });
  view.getByRole("button").focus();
  view.rerender(page("second"));
  expect(document.activeElement).toBe(
    view.getByRole("heading", { name: "second" }),
  );
});
