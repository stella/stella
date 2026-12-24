import type { ReactElement } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register();
const { act, cleanup, render } = await import("@testing-library/react");
const { Tooltip, TooltipPopup, TooltipTrigger } = await import("./tooltip");

afterEach(cleanup);
afterAll(async () => await unregisterDomEnvironment());

const show = (trigger: ReactElement, onOpenChange?: (open: boolean) => void) =>
  render(
    <>
      <button type="button">Before</button>
      <div id="popup">
        <button type="button">In the popup</button>
      </div>
      <Tooltip onOpenChange={onOpenChange}>
        <TooltipTrigger render={trigger}>Trigger</TooltipTrigger>
        <TooltipPopup>Name</TooltipPopup>
      </Tooltip>
    </>,
  );

/** Moves the focus to the trigger from the element named, or from none. */
const focusFrom = async (
  view: ReturnType<typeof show>,
  from: string | null,
) => {
  await act(async () => {
    if (from !== null) {
      view.getByText(from).focus();
    }
    view.getByText("Trigger").focus();
  });
};

const isOpen = () =>
  document.querySelector('[data-slot="tooltip-popup"]') !== null;

const closed = <button aria-expanded="false" type="button" />;
const expanded = (
  <button aria-controls="popup" aria-expanded="true" type="button" />
);

test.each([
  { from: null, open: false, trigger: closed },
  {
    from: null,
    open: false,
    trigger: <button aria-haspopup="menu" type="button" />,
  },
  { from: "Before", open: true, trigger: closed },
  // Tabbing back out of a section that stays open is the reader's own move.
  { from: "In the popup", open: true, trigger: expanded },
  // A trigger that opens nothing has no popup to get the focus back from.
  { from: null, open: true, trigger: <button type="button" /> },
])("focus from $from opens the tooltip: $open", async (row) => {
  const { from, open, trigger } = row;
  const reported: boolean[] = [];
  const view = show(trigger, (next) => {
    reported.push(next);
  });
  await focusFrom(view, from);
  expect(isOpen()).toBe(open);
  expect(reported).toEqual(open ? [true] : []);
});
