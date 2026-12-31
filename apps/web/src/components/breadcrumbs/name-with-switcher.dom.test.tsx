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

const { act, cleanup, render } = await import("@testing-library/react");
const { NameWithSwitcher } = await import("./name-with-switcher");

const BOX_WIDTH = 100;
const DOTS_WIDTH = 12;
/** The width of a letter in the font on screen. */
let letterWidth = 10.5;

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
  const pen = { font: "", measureText: () => ({ width: DOTS_WIDTH }) };
  spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    // SAFETY: the measurement only sets the font and reads a text's width.
    () => pen as unknown as null,
  );
});

afterEach(() => {
  cleanup();
  mock.restore();
  Reflect.deleteProperty(document, "fonts");
});

afterAll(unregisterDomEnvironment);

const name = "Supply agreement for the warehouse";

const renderName = () => {
  const { getByTestId } = render(
    <NameWithSwitcher switcher={<i data-testid="arrow" />}>
      <b data-slot="truncated-text">{name}</b>
    </NameWithSwitcher>,
  );
  return () => getByTestId("arrow").parentElement?.style.insetInlineEnd;
};

test("the arrow stands on the blank after a shortened name", () => {
  const arrowOffset = renderName();
  // Eight letters of 10.5 and the dots fill 96 of 100.
  expect(arrowOffset()).toBe("4px");
});

test("the arrow follows when the font of a shortened name arrives", () => {
  const arrowOffset = renderName();
  letterWidth = 9;
  act(() => {
    document.fonts.dispatchEvent(new Event("loadingdone"));
  });
  // Nine letters of 9 and the dots fill 93 of 100.
  expect(arrowOffset()).toBe("7px");
});
