import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json" with { type: "json" };

GlobalRegistrator.register({
  url: "http://localhost:3000/knowledge/templates",
});
const originalFetch = globalThis.fetch;
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { MEMBER_SESSION } =
  await import("@/lib/account/auth-session.test-fixtures");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { TemplateTagsDialog } = await import("./template-tags-dialog");

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});
afterAll(async () => await unregisterDomEnvironment());

const TEMPLATE = {
  updatedAt: "2026-12-01T09:00:00.000Z",
  id: "44444444-4444-4444-8444-444444444444",
  tags: ["lease"],
};

test("a tag typed without confirming it is saved with the others", async () => {
  const patches: unknown[] = [];
  const opens: boolean[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      if (new URL(request.url).pathname.startsWith("/api/auth/")) {
        return Response.json(MEMBER_SESSION);
      }
      patches.push(await request.json());
      return Response.json({
        id: TEMPLATE.id,
        updatedAt: "2026-12-02T09:00:00.000Z",
      });
    },
    { preconnect: originalFetch.preconnect },
  );
  const client = new QueryClient();
  client.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
  render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <TooltipProvider>
          <TemplateTagsDialog
            onOpenChange={(open) => {
              opens.push(open);
            }}
            open
            suggestions={[]}
            template={TEMPLATE}
          />
        </TooltipProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  fireEvent.change(
    screen.getByPlaceholderText(messages.templates.tagPlaceholder),
    { target: { value: " office " } },
  );
  fireEvent.click(screen.getByRole("button", { name: messages.common.save }));
  await waitFor(() => expect(opens).toEqual([false]));
  expect(patches).toEqual([
    { expectedUpdatedAt: TEMPLATE.updatedAt, tags: ["lease", "office"] },
  ]);
});
