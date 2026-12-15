import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { stellaToast } from "@stll/ui/toast";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000" });
const { cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AnalyticsContext, getAnalytics } =
  await import("@/lib/analytics/provider");
const { resetUserErrorReportDedupeForTests } =
  await import("@/lib/errors/user-toast");
const { InvoicePdfDownloadButton } =
  await import("./invoice-pdf-download-button");

afterEach(() => {
  cleanup();
  mock.restore();
  resetUserErrorReportDedupeForTests();
});
afterAll(async () => await unregisterDomEnvironment());

test("a refused download is reported once under the export wording", async () => {
  const toast = spyOn(stellaToast, "add").mockReturnValue("failure");
  const capture = spyOn(getAnalytics(), "captureError");
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        return request.method === "POST"
          ? Response.json({
              downloadUrl: "https://storage.local/invoice",
              fileName: "2026-0017.pdf",
            })
          : new Response("denied", { status: 403 });
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );

  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <AnalyticsContext value={getAnalytics()}>
          <QueryClientProvider client={new QueryClient()}>
            <InvoicePdfDownloadButton
              invoiceId="invoice"
              workspaceId="matter"
            />
          </QueryClientProvider>
        </AnalyticsContext>
      </FormattingProvider>
    </IntlProvider>,
  );
  fireEvent.click(screen.getByRole("button"));

  await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
  expect(toast.mock.calls[0]?.[0]).toMatchObject({
    title: messages.workspaces.views.exportFailed,
    type: "error",
  });
  expect(capture).toHaveBeenCalledTimes(1);
  expect(capture.mock.calls[0]?.[0]).toMatchObject({
    code: "file_storage_refused",
    status: 403,
  });
});
