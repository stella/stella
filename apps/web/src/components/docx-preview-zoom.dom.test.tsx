import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json" with { type: "json" };

GlobalRegistrator.register();
const { act, cleanup, fireEvent, render, renderHook, screen } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { FloatingZoomControls } =
  await import("@/components/inspector/zoom-controls");
const { useDocxPreviewZoom, useDocxWheelZoom } =
  await import("./docx-preview-zoom");

afterAll(async () => {
  cleanup();
  await unregisterDomEnvironment();
});

const viewport = (width: number) => {
  const node = document.createElement("div");
  Object.defineProperties(node, {
    clientWidth: { value: width },
    offsetWidth: { value: width },
  });
  return node;
};

test("buttons and pinch zoom the same DOCX viewport and reset fits its current width", () => {
  const container = { current: viewport(424) };
  const editor = {
    current: {
      getZoom: () => 1,
      setZoom: () => {
        expect.unreachable(
          "Controlled wheel must use the same scale as buttons",
        );
      },
    },
  };
  const { result } = renderHook(() => {
    const zoom = useDocxPreviewZoom();
    useDocxWheelZoom(container, editor, zoom.onWheelZoom);
    return zoom;
  });
  act(() => result.current.containerRef(container.current));
  const controls = () => (
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <TooltipProvider>
        <FloatingZoomControls {...result.current.controls} />
      </TooltipProvider>
    </IntlProvider>
  );
  const view = render(controls());
  const button = (name: string) => screen.getByRole("button", { name });
  const { resetZoom, zoomIn, zoomOut } = messages.common;
  expect(result.current.targetZoom).toBe(0.5);
  expect(button(resetZoom).getAttribute("aria-disabled")).toBe("true");
  fireEvent.click(button(zoomIn));
  expect(result.current.targetZoom).toBe(0.7);
  // happy-dom's WheelEvent extends UIEvent and drops modifier keys.
  const wheel = (deltaY: number, modifier?: "ctrlKey" | "metaKey") => {
    const event = new WheelEvent("wheel", { deltaY, cancelable: true });
    if (modifier) {
      Object.defineProperty(event, modifier, { value: true });
    }
    fireEvent(container.current, event);
    return event.defaultPrevented;
  };
  expect(wheel(-40)).toBe(false);
  expect(result.current.targetZoom).toBe(0.7);
  expect(wheel(-40, "ctrlKey")).toBe(true);
  expect(result.current.targetZoom).toBe(0.9);
  fireEvent.click(button(zoomOut));
  expect(result.current.targetZoom).toBe(0.7);
  for (const [deltaY, limit, label] of [
    [-500, 2, zoomIn],
    [500, 0.25, zoomOut],
  ] as const) {
    expect(wheel(deltaY, "metaKey")).toBe(true);
    view.rerender(controls());
    expect(result.current.targetZoom).toBe(limit);
    expect(button(label).getAttribute("aria-disabled")).toBe("true");
  }
  act(() => result.current.containerRef(viewport(628)));
  expect(result.current.targetZoom).toBe(0.25);
  fireEvent.click(button(resetZoom));
  expect(result.current.targetZoom).toBe(0.75);
});
