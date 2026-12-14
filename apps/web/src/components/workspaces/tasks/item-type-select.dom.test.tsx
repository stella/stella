import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { LIST_ITEM_TYPES } from "@stll/api-contract/entity-options";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import cs from "@/i18n/langs/cs.json" with { type: "json" };

GlobalRegistrator.register({ url: "http://localhost:3000" });
const { cleanup, fireEvent, render, screen } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { ItemTypeSelect } = await import("./item-type-select");

afterEach(cleanup);
afterAll(async () => {
  await unregisterDomEnvironment();
});

for (const type of LIST_ITEM_TYPES) {
  test(`lists show an example and allow selecting ${type}`, async () => {
    const changes: string[] = [];
    render(
      <IntlProvider locale="cs" messages={cs} timeZone="UTC">
        <ItemTypeSelect
          ariaLabel={cs.common.kind}
          placement="form"
          value="task"
          onChange={(value) => {
            changes.push(value);
          }}
        />
      </IntlProvider>,
    );
    fireEvent.click(screen.getByRole("button"));
    const more = await screen.findByRole("button", {
      name: cs.common.itemTypeMore,
    });
    expect(more.getAttribute("aria-expanded")).toBe("false");
    if (type !== "task" && type !== "event") {
      fireEvent.click(more);
      expect(more.getAttribute("aria-expanded")).toBe("true");
    }
    fireEvent.click(await screen.findByText(cs.common.itemTypeExamples[type]));
    expect(changes).toEqual([type]);
  });
}
