import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import type { ConditionNode } from "@stll/conditions";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json" with { type: "json" };

import { defaultEntityViews } from "./defaults.logic";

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

const defaultView = defaultEntityViews().at(0);
if (defaultView === undefined) {
  throw new Error("Missing the default inbox view");
}
const defaultLayout = defaultView.layout;
const filter = {
  type: "predicate",
  operand: { type: "kind" },
  op: "in",
  value: ["document"],
} satisfies ConditionNode;
const descendingDueDate = { propertyId: "_due-date", desc: true };

test.each([
  {
    state: "the default view",
    layout: defaultLayout,
    name: "View settings",
    dot: false,
  },
  {
    state: "no sort",
    layout: { ...defaultLayout, sorts: [] },
    name: "View settings",
    dot: false,
  },
  {
    state: "an active filter",
    layout: { ...defaultLayout, filters: [...defaultLayout.filters, filter] },
    name: "View settings, filters active",
    dot: true,
  },
  {
    state: "a descending due-date sort",
    layout: { ...defaultLayout, sorts: [descendingDueDate] },
    name: "View settings, sorting active",
    dot: true,
  },
  {
    state: "both a filter and a non-default sort",
    layout: { ...defaultLayout, filters: [filter], sorts: [descendingDueDate] },
    name: "View settings, filters and sorting active",
    dot: true,
  },
])("the overflow reflects $state", ({ layout, name, dot }) => {
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <EntityViewToolbarOverflow
        layout={layout}
        filters={null}
        sorts={null}
        settings={null}
      />
    </IntlProvider>,
  );

  const trigger = screen.getByRole("button", { name, exact: true });
  const indicator = trigger.querySelector(
    '[data-slot="view-settings-active-indicator"]',
  );
  expect(indicator !== null).toBe(dot);
  if (indicator !== null) {
    expect(indicator.getAttribute("aria-hidden")).toBe("true");
  }
});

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
          layout={defaultLayout}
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
