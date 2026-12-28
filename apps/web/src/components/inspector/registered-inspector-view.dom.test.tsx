import { lazy } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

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
  render: lazy(async () => await neverLoads.promise),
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
