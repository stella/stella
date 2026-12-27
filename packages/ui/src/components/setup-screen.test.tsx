import { renderToStaticMarkup } from "react-dom/server";

import { expect, test } from "bun:test";

import { SetupFooter } from "./setup-screen";

const act = () => undefined;

test("the footer draws the arrow of its way back, turned with the reading direction", () => {
  const markup = renderToStaticMarkup(
    <SetupFooter
      back={{ label: "Back", onAct: act }}
      primary={{ label: "Continue", onAct: act }}
    />,
  );
  expect(markup.match(/<svg/gu)).toHaveLength(1);
  expect(markup).toContain("rtl:-scale-x-100");
  expect(markup.indexOf("<svg")).toBeLessThan(markup.indexOf("Back"));
  expect(markup.indexOf("Back")).toBeLessThan(markup.indexOf("Continue"));
});

test("a first step has no arrow", () => {
  const markup = renderToStaticMarkup(
    <SetupFooter primary={{ label: "Continue", onAct: act }} />,
  );
  expect(markup).not.toContain("<svg");
});
