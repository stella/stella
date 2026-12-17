import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json" with { type: "json" };

GlobalRegistrator.register({
  url: "http://localhost:3000/workspaces/matter-fixture",
});
const originalFetch = globalThis.fetch;
const { act, cleanup, render, screen } = await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { SharepointAccessWarningDialog } =
  await import("./sharepoint-access-warning-dialog");

afterEach(async () => {
  await act(async () => cleanup());
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const WORKSPACE_ID = "matter-fixture";
const LONG_EMAIL =
  "a.very.long.mailbox.name.that.has.no.place.to.break@a-long-firm-domain.example.test";
/** More readers than the list names, with long names and addresses. */
const READERS = Array.from({ length: 12 }, (_, index) => ({
  userId: `reader-${index}`,
  name: `Maria Antonietta Esposito-Bianchi ${index}`,
  email: index === 0 ? LONG_EMAIL : `reader${index}@example.test`,
  image: null,
}));

type ReadersAnswer = "readers" | "pending" | "failure";

const mount = (answer: ReadersAnswer) => {
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const { pathname } = new URL(new Request(input, init).url);
      if (!pathname.endsWith(`/sharepoint/readers/${WORKSPACE_ID}`)) {
        return Response.json(
          { message: `Unexpected request: ${pathname}` },
          { status: 500 },
        );
      }
      switch (answer) {
        case "readers":
          return Response.json({
            policy: "warn",
            visibility: "admins_and_assigned",
            readers: READERS,
          });
        case "pending":
          return await Promise.withResolvers<Response>().promise;
        case "failure":
          return Response.json({ message: "Unavailable" }, { status: 503 });
        default:
          answer satisfies never;
          throw new Error("Unknown readers answer");
      }
    },
    { preconnect: () => undefined },
  );
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <AuthenticatedUserProvider
          user={{
            activeOrganizationId: "organization-fixture",
            email: "lawyer@example.test",
            id: "user",
            image: null,
            name: "Lawyer",
            preferredName: null,
            timezoneId: "Europe/Rome",
            wordEditShortcut: null,
          }}
        >
          <SharepointAccessWarningDialog
            confirmLabel="Import"
            onCancel={() => undefined}
            onConfirm={() => undefined}
            open
            pending={false}
            workspaceId={WORKSPACE_ID}
          />
        </AuthenticatedUserProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
};

const slotOf = (element: Element | null | undefined) =>
  element instanceof HTMLElement ? element.dataset["slot"] : undefined;

/**
 * The padded panel holding `element`, inside a scroll area that lies between
 * the dialog's header and footer.
 */
const scrollingPanel = (element: HTMLElement) => {
  const panel = element.closest<HTMLElement>(
    '[data-slot="alert-dialog-panel"]',
  );
  expect(panel).not.toBeNull();
  const scroller = panel?.closest<HTMLElement>(
    '[data-slot="scroll-area-viewport"]',
  )?.parentElement;
  expect(scroller).not.toBeNull();
  expect(slotOf(scroller?.previousElementSibling)).toBe("alert-dialog-header");
  expect(slotOf(scroller?.nextElementSibling)).toBe("alert-dialog-footer");
};

test("the readers sit in the padded panel that scrolls, and long addresses wrap", async () => {
  mount("readers");

  const first = await screen.findByText(READERS[0]?.name ?? "");
  scrollingPanel(first);
  const longEmail = screen.getByText(LONG_EMAIL).closest("li");
  expect(longEmail?.className.split(" ")).toContain("wrap-anywhere");
  expect(
    screen.getByText(messages.sharepoint.accessWarning.readers),
  ).toBeDefined();
});

test("the loading state sits in the same panel", async () => {
  mount("pending");

  scrollingPanel(await screen.findByRole("status"));
});

test("a failed read sits in the same panel", async () => {
  mount("failure");

  scrollingPanel(await screen.findByRole("alert"));
});
