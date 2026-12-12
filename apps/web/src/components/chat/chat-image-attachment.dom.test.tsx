import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/chat" });

const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { ChatImageAttachment } = await import("./chat-image-attachment");
const { urlMediaSource } = await import("@/lib/files/api-file-source");
const en = (await import("@/i18n/langs/en.json")).default;

afterEach(() => {
  cleanup();
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const ALT = "site-plan.png";
const THUMBNAIL_URL = "https://documents.example.test/site-plan-thumb.webp";
const FULL_URL = "https://documents.example.test/site-plan.png";

test("a sent image whose thumbnail fails still opens its full picture", async () => {
  const view = render(
    <QueryClientProvider client={new QueryClient()}>
      <IntlProvider locale="en" messages={en}>
        <TooltipProvider>
          <ChatImageAttachment
            alt={ALT}
            full={urlMediaSource(FULL_URL)}
            mimeType="image/png"
            thumbnail={urlMediaSource(THUMBNAIL_URL)}
          />
        </TooltipProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );

  act(() => {
    fireEvent.error(view.getByAltText(ALT));
  });
  expect(view.getByRole("img", { name: ALT }).tagName).toBe("SPAN");

  fireEvent.click(
    view.getByRole("button", { name: `${en.common.preview}: ${ALT}` }),
  );

  await waitFor(() => {
    expect(
      [...document.querySelectorAll("img")].map((image) =>
        image.getAttribute("src"),
      ),
    ).toEqual([FULL_URL]);
  });
});
