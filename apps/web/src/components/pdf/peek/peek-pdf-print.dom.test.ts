import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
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
import { rejectionOf } from "@stll/property-testing/rejection";

GlobalRegistrator.register({
  settings: { enableIframePageLoading: true },
  url: "http://localhost:3000/document",
});

const { printPdfBuffer } = await import("./peek-pdf-print");

beforeEach(() => {
  // A blank page loads later than the tests end the frame's loading themselves.
  spyOn(URL, "createObjectURL").mockReturnValue("about:blank");
});

afterEach(() => {
  mock.restore();
  document.body.replaceChildren();
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

/** Start a print whose frame shows a window of our own. */
const startPrint = (print: () => void) => {
  const printed = printPdfBuffer(new ArrayBuffer(8));
  const frame =
    document.querySelector("iframe") ?? panic("No frame holds the PDF");
  Object.defineProperty(frame, "contentWindow", {
    value: Object.assign(new EventTarget(), { print }),
  });
  return { frame, printed };
};

test("a print settles once the dialog was asked for", async () => {
  let asked = 0;
  const { frame, printed } = startPrint(() => {
    asked += 1;
  });
  expect(asked).toBe(0);
  frame.dispatchEvent(new Event("load"));
  await printed;
  expect(asked).toBe(1);
  // The dialog reads the frame until it closes.
  expect(frame.isConnected).toBe(true);
  frame.contentWindow?.dispatchEvent(new Event("afterprint"));
  expect(frame.isConnected).toBe(false);
});

test("a PDF that cannot be printed fails for the caller", async () => {
  const refused = startPrint(() => {
    throw new DOMException("Not allowed", "NotAllowedError");
  });
  refused.frame.dispatchEvent(new Event("load"));
  expect(await rejectionOf(refused.printed)).toMatchObject({
    message: "The browser refused to print",
    cause: { name: "NotAllowedError" },
  });
  expect(refused.frame.isConnected).toBe(false);

  const broken = startPrint(() => undefined);
  broken.frame.dispatchEvent(new Event("error"));
  expect(await rejectionOf(broken.printed)).toMatchObject({
    message: "The printable PDF did not load",
  });
  expect(broken.frame.isConnected).toBe(false);
});
