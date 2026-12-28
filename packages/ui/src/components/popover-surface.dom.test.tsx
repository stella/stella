import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register();
const { cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { Popover, PopoverPanel, PopoverPopup, PopoverTrigger } =
  await import("./popover");

afterEach(cleanup);
afterAll(async () => await unregisterDomEnvironment());

const surfaces = () =>
  document.querySelectorAll('[data-slot="popover-popup"]').length;

type OpenOptions = {
  view: ReturnType<typeof render>;
  trigger: string;
  content: string;
};

const open = async ({ view, trigger, content }: OpenOptions) => {
  fireEvent.click(view.getByRole("button", { name: trigger }));
  await waitFor(() => expect(document.body.textContent).toContain(content));
};

const renderPopover = (popup: ReactNode) =>
  render(
    <Popover>
      <PopoverTrigger>Clause 7</PopoverTrigger>
      {popup}
    </Popover>,
  );

test.each([
  ["panel", <PopoverPanel key="panel">The cap is still there</PopoverPanel>],
  ["popup", <PopoverPopup key="popup">The cap is still there</PopoverPopup>],
])(
  "a %s inside the popover's own popup shares its surface",
  async (_, inner) => {
    const view = renderPopover(<PopoverPopup>{inner}</PopoverPopup>);
    await open({
      view,
      trigger: "Clause 7",
      content: "The cap is still there",
    });
    expect(surfaces()).toBe(1);
  },
);

test("a popover inside a popover keeps a surface of its own", async () => {
  const view = renderPopover(
    <PopoverPanel>
      <p>The cap is still there</p>
      <Popover>
        <PopoverTrigger>Index</PopoverTrigger>
        <PopoverPanel>Consumer prices</PopoverPanel>
      </Popover>
    </PopoverPanel>,
  );
  await open({ view, trigger: "Clause 7", content: "The cap is still there" });
  await open({ view, trigger: "Index", content: "Consumer prices" });
  expect(surfaces()).toBe(2);
});
