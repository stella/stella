import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { BrowserSiteNote } from "@/features/chat/browser-control/browser-site-notes";
import type { BrowserSite } from "@/features/chat/browser-control/browser-sites.logic";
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
const { DialogProvider } = await import("@stll/ui/dialog-context");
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

test("once a site went, the next press takes no approval from another", async () => {
  const labels = messages.settings.connections;
  const writes: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const { method, url } = new Request(input, init);
      if (method !== "GET") {
        writes.push(`${method} ${new URL(url).pathname}`);
      }
      return await Promise.resolve(Response.json({}));
    },
    { preconnect: () => undefined },
  );
  const allowed = {
    origin: "https://allowed.example.test",
    grant: {
      id: toSafeId<"chatBrowserSiteGrant">(
        "0199a3c4-5b6d-7e8f-9a0b-000000001001",
      ),
      origin: "https://allowed.example.test",
    },
    notes: [],
  } satisfies BrowserSite;
  const client = new QueryClient();
  const withSites = (visible: readonly BrowserSite[]) => (
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en-GB" timeZone="UTC">
          <AuthenticatedUserProvider user={USER}>
            <DialogProvider
              labels={{
                close: messages.common.close,
                unsavedChanges: messages.common.unsavedChanges,
                unsavedChangesClose: messages.common.unsavedChanges,
              }}
            >
              <BrowserSitesGroup sites={{ visible }} />
            </DialogProvider>
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>
  );
  const { rerender } = render(
    withSites([
      { origin: "https://register.example.test", grant: null, notes: [NOTE] },
      allowed,
    ]),
  );
  const remove = screen.getByRole("button", {
    name: labels.browserSiteDeleteNotesFor.replace(
      "{site}",
      () => "register.example.test",
    ),
  });
  remove.focus();
  fireEvent.click(remove);
  const dialog = await screen.findByRole("alertdialog");
  await waitFor(() =>
    expect(dialog.contains(document.activeElement)).toBe(true),
  );
  fireEvent.click(
    within(dialog).getByRole("button", { name: labels.browserSiteDeleteNotes }),
  );
  await waitFor(() => expect(dialog.isConnected).toBe(false));
  await act(async () => rerender(withSites([allowed])));
  expect(remove.isConnected).toBe(false);

  const before = writes.length;
  const { activeElement } = document;
  expect(activeElement?.matches("li")).toBe(true);
  expect(activeElement?.textContent).toContain("allowed.example.test");
  // What a browser does for Enter on the focused element.
  await act(async () => {
    if (activeElement instanceof HTMLButtonElement) {
      activeElement.click();
    }
  });
  expect(writes).toHaveLength(before);
});
