import type { ReactElement } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register();
const { act, cleanup, render, fireEvent } =
  await import("@testing-library/react");
const { Tooltip, TooltipProvider, TooltipPopup, TooltipTrigger } =
  await import("./tooltip");

afterEach(cleanup);
afterAll(async () => await unregisterDomEnvironment());

const show = (trigger: ReactElement, onOpenChange?: (open: boolean) => void) =>
  render(
    <TooltipProvider>
      <button type="button">Before</button>
      <div id="popup">
        <button type="button">In the popup</button>
      </div>
      <Tooltip onOpenChange={onOpenChange}>
        <TooltipTrigger render={trigger}>Trigger</TooltipTrigger>
        <TooltipPopup>Name</TooltipPopup>
      </Tooltip>
    </TooltipProvider>,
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
])("keyboard focus from $from opens the tooltip: $open", async (row) => {
  const { from, open, trigger } = row;
  const reported: boolean[] = [];
  const view = show(trigger, (next) => {
    reported.push(next);
  });
  fireEvent.keyDown(document, { key: "Tab" });
  await focusFrom(view, from);
  expect(isOpen()).toBe(open);
  expect(reported).toEqual(open ? [true] : []);
});

test.each(["mouse", "touch"])(
  "focus moved after a %s press does not announce a popup",
  async (pointerType) => {
    const view = show(<button type="button" aria-label="Record" />);
    const before = view.getByText("Before");
    fireEvent.pointerDown(before, { pointerType });
    fireEvent.keyDown(before, { key: "Shift", shiftKey: true });
    fireEvent.click(before);
    await focusFrom(view, "Before");
    expect(isOpen()).toBe(false);
    fireEvent.keyDown(view.getByText("Trigger"), { key: "Tab" });
    await focusFrom(view, "Before");
    expect(isOpen()).toBe(true);
  },
);

test("closing a nested provider after a pointer press keeps the outer focus quiet", async () => {
  const surface = (nested: boolean) => (
    <TooltipProvider>
      {nested && (
        <TooltipProvider>
          <button type="button">Picker</button>
        </TooltipProvider>
      )}
      <Tooltip>
        <TooltipTrigger>Next</TooltipTrigger>
        <TooltipPopup>Next action</TooltipPopup>
      </Tooltip>
    </TooltipProvider>
  );
  const view = render(surface(true));
  fireEvent.pointerDown(view.getByText("Picker"), { pointerType: "mouse" });
  view.rerender(surface(false));
  await act(async () => {
    view.getByText("Next").focus();
  });
  expect(isOpen()).toBe(false);
});

test("a plain keydown event neither throws nor changes the last input", async () => {
  const view = show(<button type="button" />);
  fireEvent.pointerDown(view.getByText("Before"), { pointerType: "mouse" });
  const errors: string[] = [];
  const report = (event: ErrorEvent) => {
    errors.push(event.message);
  };
  window.addEventListener("error", report);
  try {
    document.dispatchEvent(new Event("keydown"));
    await focusFrom(view, "Before");
    expect(errors).toEqual([]);
    expect(isOpen()).toBe(false);
  } finally {
    window.removeEventListener("error", report);
  }
});
