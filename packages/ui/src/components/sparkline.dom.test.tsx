import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register();
const { cleanup, render } = await import("@testing-library/react");
const { Sparkline } = await import("./sparkline");

afterEach(cleanup);
afterAll(async () => {
  cleanup();
  await unregisterDomEnvironment();
});

test("reads out as one image named by its label", () => {
  const view = render(
    <Sparkline label="54 uses in the last 90 days" values={[1, 3, 2, 8]} />,
  );
  const image = view.getByRole("img", { name: "54 uses in the last 90 days" });
  expect(image.tagName.toLowerCase()).toBe("svg");
  expect(image.querySelectorAll("path")).toHaveLength(2);
  expect(image.dataset["flat"]).toBeUndefined();
});

test("draws an all-zero series as one fainter line, without a fill", () => {
  const view = render(<Sparkline label="No uses" values={[0, 0, 0]} />);
  const image = view.getByRole("img", { name: "No uses" });
  const paths = image.querySelectorAll("path");
  expect(image.dataset["flat"]).toBe("");
  expect(paths).toHaveLength(1);
  expect(paths.item(0).getAttribute("stroke-opacity")).toBe("0.5");
});

test("carries the right-to-left mirror class for its time axis", () => {
  // The mirror itself is CSS: the `rtl:` variant flips the drawing only
  // inside an element with `dir="rtl"`, so this checks the class contract;
  // the playground shows both directions.
  const view = render(
    <div dir="rtl">
      <Sparkline label="Uses" values={[0, 4, 9]} />
    </div>,
  );
  const image = view.getByRole("img", { name: "Uses" });
  expect(image.closest("[dir=rtl]")).not.toBeNull();
  expect(image.getAttribute("class")?.split(" ")).toContain("rtl:-scale-x-100");
});
