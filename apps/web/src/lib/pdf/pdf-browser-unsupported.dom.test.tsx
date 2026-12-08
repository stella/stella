import { Suspense } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/" });

// Records whether PDF.js was loaded: in a browser that cannot run it, it
// must not be.
let pdfjsLoads = 0;
await mock.module("pdfjs-dist", () => {
  pdfjsLoads += 1;
  return {};
});

const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { cleanup, render, screen } = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const messages = (await import("@/i18n/langs/en.json")).default;
const { PDFViewport } = await import("@/lib/pdf/pdf-viewport");
const { loadPdfjs } = await import("@/lib/pdf/pdfjs-loader");
const { BrowserFeatureUnsupportedError } =
  await import("@/lib/browser-support/gated-feature-loader");
const { renderPage } = await import("@/lib/pdf/pdf-renderer");
const { default: floor } =
  await import("@/lib/browser-support/browser-floor.gen.json");
const { BROWSER_UPDATE_HELP, GENERAL_BROWSER_HELP } =
  await import("@/lib/browser-support/browser-update");

// Stands in for a browser without one API PDF.js needs.
const sumPrecise: unknown = Reflect.get(Math, "sumPrecise");
beforeEach(() => {
  Reflect.deleteProperty(Math, "sumPrecise");
  pdfjsLoads = 0;
});
afterEach(() => {
  cleanup();
  Object.defineProperty(Math, "sumPrecise", {
    configurable: true,
    value: sumPrecise,
    writable: true,
  });
});
afterAll(async () => {
  mock.restore();
  await unregisterDomEnvironment();
});

test("loadPdfjs names the missing APIs and does not load PDF.js", async () => {
  const error = await loadPdfjs().then(
    () => null,
    (error_: unknown) => error_,
  );
  expect(BrowserFeatureUnsupportedError.is(error)).toBe(true);
  expect(
    BrowserFeatureUnsupportedError.is(error) ? error.missing : null,
  ).toEqual(["Math.sumPrecise"]);
  expect(pdfjsLoads).toBe(0);
});

test("the PDF viewer shows how to go on instead of the document", async () => {
  const queryClient = new QueryClient();
  render(
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages}>
        <Suspense fallback="loading">
          <PDFViewport
            buffer={new ArrayBuffer(8)}
            fileId="file-1"
            pageSource="document"
            renderPage={() => null}
          />
        </Suspense>
      </IntlProvider>
    </QueryClientProvider>,
  );
  const status = await screen.findByRole("status");
  const text = messages.browserUpdate;
  // No boot gate ran here, so the browser is unknown: every vendor's help.
  expect(
    [...status.querySelectorAll("p")].slice(0, 3).map((p) => p.textContent),
  ).toEqual([
    text.pdfTitle,
    text.pdfReason,
    text.minimums
      .replace("{chrome}", () => floor.pdf.chrome)
      .replace("{edge}", () => floor.pdf.edge)
      .replace("{firefox}", () => floor.pdf.firefox)
      .replace("{safari}", () => floor.pdf.safari),
  ]);
  expect(
    [...status.querySelectorAll("a")].map((link) => link.getAttribute("href")),
  ).toEqual(GENERAL_BROWSER_HELP.map((id) => BROWSER_UPDATE_HELP[id].href));
  expect(status.textContent).toContain(text.otherBrowser);
  expect(screen.getByRole("button", { name: text.reload })).toBeDefined();
  expect(screen.getByText(text.details)).toBeDefined();
  expect(pdfjsLoads).toBe(0);
  queryClient.clear();
});

test("rendering a page answers in place too, never as a render failure", async () => {
  // Only the loader runs before the error; the page is never touched.
  const result = await renderPage(
    Object.create(null),
    Object.create(null),
    new AbortController().signal,
  );
  expect(result.isErr() ? result.error.code : "ok").toBe("BROWSER_UNSUPPORTED");
  expect(pdfjsLoads).toBe(0);
});
