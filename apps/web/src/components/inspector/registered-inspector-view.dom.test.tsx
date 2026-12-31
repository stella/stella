import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { GenericTab } from "@/components/inspector/inspector-store-types";
import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000" });
const { act, cleanup, fireEvent, render, screen } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { registerInspectorView } =
  await import("@/components/inspector/view-registry");
const { useInspectorTabsStore } =
  await import("@/components/inspector/inspector-tabs-store");
const { inspectorViewPart } = await import("./inspector-view-part");
const { RegisteredInspectorView } =
  await import("@/components/inspector/registered-inspector-view");

afterEach(async () => {
  await act(async () => cleanup());
  useInspectorTabsStore.setState(useInspectorTabsStore.getInitialState(), true);
});
afterAll(unregisterDomEnvironment);

const neverLoads = Promise.withResolvers<{ default: () => null }>();
const LOADING_VIEW = "test-loading-view";
registerInspectorView<null>({
  type: LOADING_VIEW,
  audience: "member",
  render: inspectorViewPart<null>(async () => await neverLoads.promise),
  railIcon: () => null,
  validate: (payload): payload is null => payload === null,
  ariaLabel: (tab) => tab.label,
});

const tabOf = (viewType: string): GenericTab => ({
  type: "view",
  viewType,
  id: viewType,
  label: viewType,
  payload: null,
});

// On a phone the panel fills the screen, so Back is the only way out.
for (const [state, viewType] of [
  ["its code loads", LOADING_VIEW],
  ["its route has not registered it", "test-unregistered-view"],
] as const) {
  test(`a panel can be left while ${state}`, () => {
    useInspectorTabsStore.getState().setMinimized(false);
    render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <TooltipProvider>
            <RegisteredInspectorView
              onClose={() => undefined}
              onMoveToMain={() => undefined}
              tab={tabOf(viewType)}
            />
          </TooltipProvider>
        </FormattingProvider>
      </IntlProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: messages.common.back }));
    expect(useInspectorTabsStore.getState().minimized).toBe(true);
  });
}

test("a failed tab still has Back, Close and a local retry beside the draft", async () => {
  const type = "test-interrupted-view";
  const load = mock(async () => ({
    default: () => <div data-testid="loaded" />,
  }));
  load.mockRejectedValueOnce(
    new TypeError("Failed to fetch dynamically imported module"),
  );
  registerInspectorView<null>({
    type,
    audience: "member",
    render: inspectorViewPart<null>(load),
    railIcon: () => null,
    validate: (payload): payload is null => payload === null,
  });
  const close = mock(() => undefined);
  const report = mock(() => undefined);
  useInspectorTabsStore.getState().setMinimized(false);
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <TooltipProvider>
          <textarea dir="ltr" aria-label="Draft" />
          <RegisteredInspectorView
            tab={tabOf(type)}
            onClose={close}
            onMoveToMain={() => undefined}
          />
        </TooltipProvider>
      </FormattingProvider>
    </IntlProvider>,
    { onCaughtError: report },
  );
  const field = screen.getByRole("textbox");
  fireEvent.input(field, { target: { value: "new draft" } });
  const retry = await screen.findByRole("button", {
    name: messages.common.retry,
  });
  expect(report).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: messages.common.back }));
  expect(useInspectorTabsStore.getState().minimized).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: messages.common.close }));
  expect(close).toHaveBeenCalledTimes(1);
  fireEvent.click(retry);
  expect(await screen.findByTestId("loaded")).toBeTruthy();
  expect(load).toHaveBeenCalledTimes(2);
  expect(screen.getByRole("textbox")).toBe(field);
  expect(screen.getByDisplayValue("new draft")).toBe(field);
});
