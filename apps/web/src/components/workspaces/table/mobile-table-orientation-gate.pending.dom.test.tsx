import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/workspaces" });

const testing = await import("@testing-library/react");
const { usePortraitRevealStore } =
  await import("@/lib/workspaces/portrait-reveal-store");
const { MobileTableOrientationGateFace } =
  await import("./mobile-table-orientation-gate.pending");

const revealedView = { workspaceId: "ws-1", viewId: "view-revealed" };
const otherView = { workspaceId: "ws-1", viewId: "view-other" };

const renderFace = (view: typeof revealedView) =>
  testing.render(
    <MobileTableOrientationGateFace fit="container" view={view}>
      <div data-testid="table-skeleton" />
    </MobileTableOrientationGateFace>,
  );

beforeEach(() => {
  usePortraitRevealStore.setState({ revealed: {} });
});

afterEach(() => {
  testing.cleanup();
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

test("a view's loading face draws the rotate prompt over its skeleton", () => {
  const { container } = renderFace(revealedView);

  expect(
    container.querySelector('[data-slot="orientation-gate"]'),
  ).not.toBeNull();
  // The skeleton waits behind the prompt for a phone turned sideways.
  expect(
    container.querySelector(
      '[data-slot="orientation-gate-content"] [data-testid="table-skeleton"]',
    ),
  ).not.toBeNull();
  // A face: nothing in the prompt can be pressed before the view loads.
  expect(testing.queryAllByRole(container, "button")).toEqual([]);
});

test("a view the reader revealed loads as its skeleton, with no prompt to flash", () => {
  usePortraitRevealStore.getState().reveal(revealedView);

  const revealed = renderFace(revealedView);
  expect(
    revealed.container.querySelector('[data-slot="orientation-gate"]'),
  ).toBeNull();
  expect(revealed.getByTestId("table-skeleton")).toBeDefined();
  testing.cleanup();

  // The choice is that view's: another view still loads behind the prompt.
  const other = renderFace(otherView);
  expect(
    other.container.querySelector('[data-slot="orientation-gate"]'),
  ).not.toBeNull();
});
