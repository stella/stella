import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, mock, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { OVERLAY_LAYER_CLASS_NAMES } from "@stll/ui/overlay-layer";

import { isDisabledControl } from "@/__fixtures__/disabled-control";

GlobalRegistrator.register({ url: "http://localhost:3000" });
const { cleanup, fireEvent, render } = await import("@testing-library/react");
const { folioUIComponents } = await import("./folio-ui-components");

afterAll(async () => {
  cleanup();
  await unregisterDomEnvironment();
});

const { Button: FolioButton } = folioUIComponents;

test("a reason-gated folio Button shows its reason and keeps its presses", () => {
  const reason = "Start editing to use this";
  const trackingState = "Tracking off";
  const onClick = mock(() => undefined);
  const onKeyDown = mock(() => undefined);
  const onMouseDown = mock(() => undefined);
  // Queried through this render's own result: `screen` stays bound to the
  // DOM of whichever test file loaded Testing Library first.
  const view = render(
    <FolioButton
      aria-disabled
      aria-label="Toggle track changes"
      disabledReason={reason}
      onClick={onClick}
      onKeyDown={onKeyDown}
      onMouseDown={onMouseDown}
      size="xs"
      variant="ghost"
    >
      {trackingState}
    </FolioButton>,
  );

  const button = view.getByRole("button", { name: "Toggle track changes" });
  expect(button.getAttribute("aria-disabled")).toBe("true");
  expect(button.matches(":disabled")).toBe(false);
  expect(button.hasAttribute("title")).toBe(false);
  const describedBy = button.getAttribute("aria-describedby");
  expect(describedBy).not.toBeNull();
  expect(
    document.querySelector(`[id="${describedBy ?? ""}"]`)?.textContent,
  ).toBe(reason);

  fireEvent.mouseDown(button);
  fireEvent.click(button);
  fireEvent.keyDown(button, { key: "Enter" });
  expect(onMouseDown).toHaveBeenCalledTimes(1);
  expect(onClick).toHaveBeenCalledTimes(1);
  expect(onKeyDown).toHaveBeenCalledTimes(1);
  view.unmount();
});

test("lifting a folio Button's gate keeps the focused DOM button", () => {
  const label = "Toggle track changes";
  const trackingState = "Tracking off";
  const view = render(
    <FolioButton
      aria-disabled
      aria-label={label}
      disabledReason="Start editing to use this"
      size="xs"
    >
      {trackingState}
    </FolioButton>,
  );
  const gated = view.getByRole("button", { name: label });
  gated.focus();
  expect(document.activeElement).toBe(gated);

  view.rerender(
    <FolioButton aria-label={label} size="xs">
      {trackingState}
    </FolioButton>,
  );

  const open = view.getByRole("button", { name: label });
  expect(open).toBe(gated);
  expect(document.activeElement).toBe(gated);
  expect(open.hasAttribute("aria-disabled")).toBe(false);
  view.unmount();
});

test("a natively disabled folio Button stays inert", () => {
  const onClick = mock(() => undefined);
  const replace = "Replace";
  const view = render(
    <FolioButton disabled onClick={onClick}>
      {replace}
    </FolioButton>,
  );

  const button = view.getByRole("button", { name: "Replace" });
  expect(isDisabledControl(button)).toBe(true);
  expect(button.hasAttribute("aria-describedby")).toBe(false);
  fireEvent.click(button);
  expect(onClick).toHaveBeenCalledTimes(0);
  view.unmount();
});

test("a folio popover covers the menu it opens from and lays out its options", () => {
  const popover = folioUIComponents.Popover;
  const options = "flex gap-0.5 p-1";
  const [align, left, right] = ["Align", "Left", "Right"];
  const view = render(
    <popover.Root>
      <popover.Trigger>{align}</popover.Trigger>
      <popover.Popup className={options}>
        <button type="button">{left}</button>
        <button type="button">{right}</button>
      </popover.Popup>
    </popover.Root>,
  );
  fireEvent.click(view.getByRole("button", { name: align }));

  // Folio opens its alignment popover from the toolbar's "More" menu, so it
  // takes the menu's layer.
  const positioner = document.querySelector('[data-slot="popover-positioner"]');
  expect(positioner?.classList.contains(OVERLAY_LAYER_CLASS_NAMES.popup)).toBe(
    true,
  );
  // Folio's class lays out the options, so it holds them directly.
  expect(
    view.getByRole("button", { name: left }).parentElement?.className,
  ).toBe(options);
  view.unmount();
});

test("a folio dialog keeps a single portal and backdrop around the popup", () => {
  const { Dialog } = folioUIComponents;
  const title = "Page setup";
  const view = render(
    <Dialog.Root open>
      <Dialog.Portal>
        <Dialog.Backdrop />
        <Dialog.Popup>
          <Dialog.Title>{title}</Dialog.Title>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>,
  );
  expect(view.getByRole("dialog", { name: title })).toBeDefined();
  expect(
    document.querySelectorAll('[data-slot="dialog-backdrop"]'),
  ).toHaveLength(1);
  view.unmount();
});
