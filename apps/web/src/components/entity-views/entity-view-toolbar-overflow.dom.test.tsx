import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json" with { type: "json" };

GlobalRegistrator.register({ url: "http://localhost:3000" });
const { cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { EntityViewToolbarOverflow } =
  await import("./entity-view-toolbar-overflow");

afterEach(cleanup);
afterAll(async () => {
  await unregisterDomEnvironment();
});

const CONTROLS = {
  filters: "Kind",
  sorts: "Due date Oldest first",
  settings: "Group by",
} as const;

test.each([
  { name: "Filters", control: CONTROLS.filters },
  { name: "Sort", control: CONTROLS.sorts },
  { name: "Settings", control: CONTROLS.settings },
])(
  "the overflow exposes $name controls through its named action",
  async ({ name, control }) => {
    render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <EntityViewToolbarOverflow
          filters={<button type="button">{CONTROLS.filters}</button>}
          sorts={<button type="button">{CONTROLS.sorts}</button>}
          settings={<button type="button">{CONTROLS.settings}</button>}
        />
      </IntlProvider>,
    );

    const trigger = screen.getByRole("button", { name: "View settings" });
    expect(screen.queryByRole("button", { name: control })).toBeNull();
    expect(trigger.tabIndex).toBe(0);
    fireEvent.click(trigger);
    const menu = await screen.findByRole("menu");
    fireEvent.click(within(menu).getByRole("menuitem", { name }));

    const panel = await screen.findByRole("dialog", { name });
    expect(within(panel).getByRole("button", { name: control })).toBeDefined();
    fireEvent.click(within(panel).getByRole("button", { name: "Close" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name }) === null).toBe(true);
    });
  },
);
