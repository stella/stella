import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register();
afterAll(unregisterDomEnvironment);

test("a scroller computes as scrollable, as under the app's stylesheet", () => {
  const scroller = document.createElement("div");
  scroller.className = "overflow-auto";
  document.body.append(scroller);

  const { overflowX, overflowY } = getComputedStyle(scroller);
  expect({ overflowX, overflowY }).toEqual({
    overflowX: "auto",
    overflowY: "auto",
  });
});

test("a DOM test may call act() without configuring React itself", () => {
  expect(Reflect.get(globalThis, "IS_REACT_ACT_ENVIRONMENT")).toBe(true);
});
