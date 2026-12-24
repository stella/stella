import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/knowledge" });
const { cleanup, fireEvent, render, screen } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { PlaybooksPageView } =
  await import("@/features/knowledge/views/playbooks/playbooks-page-view");

afterEach(cleanup);
afterAll(async () => await unregisterDomEnvironment());

const noop = () => undefined;

const Playbooks = ({ names }: { names: string[] }) => (
  <PlaybooksPageView
    actions={{ open: noop }}
    source={{
      starters: { status: "ready", items: [], pendingStarterId: null },
      library: {
        playbooks: names.map((name) => ({
          id: name,
          name,
          description: null,
          status: "draft",
        })),
      },
    }}
  />
);

const show = () =>
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <TooltipProvider>
          <Playbooks names={["Nájemní smlouva", "Share purchase"]} />
        </TooltipProvider>
      </FormattingProvider>
    </IntlProvider>,
  );

const search = (value: string) =>
  fireEvent.change(screen.getByRole("searchbox"), { target: { value } });

describe("searching playbooks", () => {
  test("narrows by name, whatever the accents and case", () => {
    show();
    search("NAJEMNI");
    expect(screen.queryByText("Nájemní smlouva")).not.toBeNull();
    expect(screen.queryByText("Share purchase")).toBeNull();
  });

  test("a search with no match keeps its field and gives every item back", () => {
    show();
    search("arbitration");
    expect(screen.queryByText("Nájemní smlouva")).toBeNull();
    expect(screen.getByRole("searchbox")).toHaveProperty(
      "value",
      "arbitration",
    );
    // The field's own button and the empty list's both clear.
    const clears = screen.getAllByRole("button", { name: "Clear search" });
    fireEvent.click(clears.at(-1) ?? document.body);
    expect(screen.queryByText("Nájemní smlouva")).not.toBeNull();
    expect(screen.queryByText("Share purchase")).not.toBeNull();
  });
});
