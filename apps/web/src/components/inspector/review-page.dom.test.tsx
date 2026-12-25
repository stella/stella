import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register();

const { cleanup, render } = await import("@testing-library/react");
const { ReviewHead, ReviewPage, ReviewSteps } =
  await import("./review-checklist");
const { common, inspector } = (await import("@/i18n/langs/en.json")).default;

afterEach(cleanup);
afterAll(async () => {
  await unregisterDomEnvironment();
});

test("the bar ends with the main button, whatever order a step names them in", () => {
  const view = render(
    <ReviewPage
      main={<button type="button">{inspector.review.start.check}</button>}
      others={<button type="button">{common.back}</button>}
      place={<span data-testid="place">{1}</span>}
    >
      <p />
    </ReviewPage>,
  );
  const bar = view.getByTestId("place").parentElement?.parentElement;
  expect(bar?.textContent).toBe(
    `1${common.back}${inspector.review.start.check}`,
  );
});

const step = (name: string) => (
  <ReviewSteps>
    <ReviewPage key={name} main={<button type="button">{common.back}</button>}>
      <ReviewHead title={name} />
    </ReviewPage>
  </ReviewSteps>
);

test("a step left with the keyboard hands the focus to the next one's title", () => {
  const view = render(step("start"));
  view.getByRole("button").focus();
  view.rerender(step("result"));
  expect(document.activeElement).toBe(
    view.getByRole("heading", { name: "result" }),
  );
});

test("a step that comes while the focus is elsewhere leaves it there", () => {
  const view = render(step("start"));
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
  const view = render(page("first"));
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
  const view = render(page("first"));
  view.getByRole("button").focus();
  view.rerender(page("second"));
  expect(document.activeElement).toBe(
    view.getByRole("heading", { name: "second" }),
  );
});
