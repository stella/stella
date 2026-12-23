import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { BrowserSiteNote } from "@/features/chat/browser-control/browser-site-notes";
import messages from "@/i18n/langs/en.json" with { type: "json" };
import { toSafeId } from "@/lib/safe-id";

GlobalRegistrator.register({
  url: "http://localhost:3000/settings/account/connections",
});
const originalFetch = globalThis.fetch;
const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { stellaToast } = await import("@stll/ui/toast");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { BrowserSitesGroup } = await import("./browser-sites-group");

afterEach(async () => {
  await act(async () => cleanup());
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const USER = {
  activeOrganizationId: "org-sites",
  email: "member@example.test",
  id: "user-1",
  image: null,
  name: "Member",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};
const NOTE = {
  id: toSafeId<"chatBrowserSiteNote">("0199a3c4-5b6d-7e8f-9a0b-000000002001"),
  kind: "works",
  step: "Search",
  text: "The search field takes a file number.",
  confirmedAt: "2026-10-20T09:00:00.000Z",
} satisfies BrowserSiteNote;

test("deleting one note asks first, and a refusal is said once, in the question", async () => {
  const labels = messages.settings.connections;
  const writes: string[] = [];
  let status = 503;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const { method, url } = new Request(input, init);
      if (method !== "GET") {
        writes.push(`${method} ${new URL(url).pathname}`);
      }
      return Response.json({}, { status });
    },
    { preconnect: () => undefined },
  );
  const toast = spyOn(stellaToast, "add").mockReturnValue("failure");
  try {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en-GB" timeZone="UTC">
            <AuthenticatedUserProvider user={USER}>
              <BrowserSitesGroup
                sites={{
                  visible: [
                    {
                      origin: "https://register.example.test",
                      grant: null,
                      notes: [NOTE],
                    },
                  ],
                }}
              />
            </AuthenticatedUserProvider>
          </FormattingProvider>
        </IntlProvider>
      </QueryClientProvider>,
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: labels.browserSiteNotesCount.replace("{count}", () => "1"),
      }),
    );
    fireEvent.click(
      await screen.findByRole("button", {
        name: labels.browserSiteDeleteNote.replace(
          "{step}",
          () => `register.example.test: ${NOTE.step}`,
        ),
      }),
    );
    const question = within(await screen.findByRole("alertdialog"));
    expect(writes).toEqual([]);
    const confirm = question.getByRole("button", {
      name: labels.browserSiteNoteDelete,
    });
    fireEvent.click(confirm);
    expect((await question.findByRole("alert")).textContent).not.toBe("");
    expect(toast).not.toHaveBeenCalled();

    status = 200;
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(screen.queryByRole("alertdialog") === null).toBe(true),
    );
    const sent = `DELETE /v1/chat/browser-site-notes/${NOTE.id}`;
    expect(writes).toEqual([sent, sent]);
  } finally {
    toast.mockRestore();
  }
});
