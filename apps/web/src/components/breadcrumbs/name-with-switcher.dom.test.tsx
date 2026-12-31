import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/chat" });

const { act, cleanup, render, waitFor } =
  await import("@testing-library/react");
const { NameWithSwitcher } = await import("./name-with-switcher");

const BOX_WIDTH = 100;
const DOTS_WIDTH = 12;
/** The width of a letter in the font on screen. */
let letterWidth = 10.5;

Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
  configurable: true,
  value: () => ({ font: "", measureText: () => ({ width: DOTS_WIDTH }) }),
});

beforeEach(() => {
  letterWidth = 10.5;
  Object.defineProperty(document, "fonts", {
    configurable: true,
    value: new EventTarget(),
  });
  spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(BOX_WIDTH);
  spyOn(HTMLElement.prototype, "scrollWidth", "get").mockReturnValue(400);
  spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, BOX_WIDTH, 20),
  );
  spyOn(Range.prototype, "getBoundingClientRect").mockImplementation(function (
    this: Range,
  ) {
    return new DOMRect(this.startOffset * letterWidth, 0, letterWidth, 20);
  });
});

afterEach(() => {
  cleanup();
  mock.restore();
  Reflect.deleteProperty(document, "fonts");
});

afterAll(unregisterDomEnvironment);

const Row = ({ name }: { name: string }) => (
  <NameWithSwitcher switcher={<i data-testid="arrow" />}>
    <b data-slot="truncated-text">{name}</b>
  </NameWithSwitcher>
);

const renderName = () => {
  const { getByTestId, rerender } = render(
    <Row name="Supply agreement for the warehouse" />,
  );
  return {
    arrowOffset: () => getByTestId("arrow").parentElement?.style.insetInlineEnd,
    rename: (name: string) => {
      rerender(<Row name={name} />);
    },
  };
};

test("the arrow stands on the blank after a shortened name", () => {
  const { arrowOffset } = renderName();
  // Eight letters of 10.5 and the dots fill 96 of 100.
  expect(arrowOffset()).toBe("4px");
});

test("the arrow follows when the font of a shortened name arrives", () => {
  const { arrowOffset } = renderName();
  letterWidth = 9;
  act(() => {
    document.fonts.dispatchEvent(new Event("loadingdone"));
  });
  // Nine letters of 9 and the dots fill 93 of 100.
  expect(arrowOffset()).toBe("7px");
});

test("the arrow follows when the page turns its writing direction", async () => {
  const { arrowOffset } = renderName();
  // Nothing is laid out here: another letter width stands for the turned row.
  letterWidth = 9;
  document.documentElement.dir = "rtl";
  try {
    await waitFor(() => {
      expect(arrowOffset()).toBe("7px");
    });
  } finally {
    document.documentElement.removeAttribute("dir");
  }
});

test("the arrow follows when another name is shortened in the same box", async () => {
  const { arrowOffset, rename } = renderName();
  letterWidth = 9;
  rename("Lease of the northern warehouse");
  await waitFor(() => {
    expect(arrowOffset()).toBe("7px");
  });
});
