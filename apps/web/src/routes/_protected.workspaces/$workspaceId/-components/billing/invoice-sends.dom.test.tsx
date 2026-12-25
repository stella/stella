import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import * as v from "valibot";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { parseTimeZoneId } from "@stll/time";

import messages from "@/i18n/langs/en.json";
import type { InvoiceSends } from "@/lib/workspaces/queries/invoices";
import type { OrganizationSettings } from "@/queries/organization-settings";

GlobalRegistrator.register({ url: "http://localhost:3000" });
const originalFetch = globalThis.fetch;
const { cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { Dialog, DialogPopup } = await import("@stll/ui/dialog");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { invoiceSendsInfiniteOptions } =
  await import("@/lib/workspaces/queries/invoices");
const { toSafeId } = await import("@/lib/safe-id");
const { stellaToast } = await import("@stll/ui/toast");
const { useCallerFeatureAdmission } =
  await import("@/lib/organization/feature-access/access");
const { CALLER_FEATURE } =
  await import("@/lib/organization/feature-access/surfaces");
const { organizationSettingsOptions } =
  await import("@/queries/organization-settings");

const { rootKeys } = await import("@/lib/auth-query-options");
const { InvoiceSendsSection, SendInvoiceForm } =
  await import("./invoice-sends");

const InvoiceHistory = ({
  workspaceId,
  invoiceId,
}: {
  workspaceId: string;
  invoiceId: string;
}) => {
  const admission = useCallerFeatureAdmission(CALLER_FEATURE.invoiceLinks);
  return (
    <InvoiceSendsSection
      workspaceId={workspaceId}
      invoiceId={invoiceId}
      sendControl={
        admission === undefined
          ? { type: "hidden" }
          : { type: "available", admission, onSendAgain: () => undefined }
      }
    />
  );
};

const settingsWith = (canSend: boolean) =>
  ({
    declaredFeatureIds: ["invoice-links"],
    capabilities: {
      "invoice-links": { status: canSend ? "enabled" : "hidden" },
    },
    deploymentFeatures: { legalLists: false, invoiceLinks: true },
    documentProcessingMode: "off",
    matterNumberPattern: "{year}/{number}",
    documentNamePattern: null,
    matterNumberPadding: 3,
    matterNumberingEnabled: false,
    notificationDetailsHidden: false,
    citationStyle: null,
    myCitationStyle: null,
    practiceJurisdictions: [],
    promptCachingEnabled: true,
    aiInstructions: "",
    aiInstructionsMaxLength: 3000,
    managedAIResidency: "eu",
    memoryExtractionEnabled: false,
    localRunMaxApprovalMode: "full_auto",
    localRunNetwork: { mode: "open" },
    desktopAIActions: "preferred",
    timeMinimumUnitMinutes: 1,
    timeEditWindowDays: 30,
    timeLockedThroughMonth: null,
    timeNarrativeRequired: false,
    timeZone: parseTimeZoneId("UTC") ?? panic("UTC fixture must exist"),
    primaryJurisdictionTimeZone:
      parseTimeZoneId("UTC") ?? panic("UTC fixture must exist"),
    timeZoneSource: "organization",
  }) satisfies OrganizationSettings;

const clients: InstanceType<typeof QueryClient>[] = [];
afterEach(() => {
  globalThis.fetch = originalFetch;
  cleanup();
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
});
afterAll(async () => await unregisterDomEnvironment());

test.each([false, true])(
  "revoking an invoice link updates its status even if the response is lost, sending enabled %s",
  async (canSend) => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    clients.push(client);
    const scope = {
      workspaceId: "019086ce-4321-7000-8000-000000000001",
      invoiceId: "019086ce-4321-7000-8000-000000000002",
      userId: "invoice-member",
    };
    client.setQueryData(
      organizationSettingsOptions({
        organizationId: "invoice-org",
        userId: scope.userId,
      }).queryKey,
      settingsWith(canSend),
    );
    const history = {
      defaultRecipients: [],
      replyTo: null,
      nextCursor: null,
      limit: 20,
      items: [
        {
          id: toSafeId<"invoiceSend">("019086ce-4321-7000-8000-000000000003"),
          recipients: ["recipient@example.test"],
          failedRecipients: [],
          message: null,
          replyTo: "sender@example.test",
          language: "en",
          deliveryStatus: "delivered",
          linkStatus: "active",
          sentBy: null,
          createdAt: "2026-01-01T00:00:00Z",
          expiresAt: "2027-01-01T00:00:00Z",
          revokedAt: null,
          firstViewedAt: null,
        },
      ],
    } satisfies InvoiceSends;
    client.setQueryData(rootKeys.session, {
      user: { id: scope.userId },
      session: { activeOrganizationId: "invoice-org" },
    });
    const selected = history.items.at(0) ?? panic("Expected one active send");
    const path = `/v1/invoices/${scope.workspaceId}/${scope.invoiceId}/sends`;
    const calls: string[] = [];
    let revoked = false;
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        const pathname = new URL(request.url).pathname;
        if (!pathname.startsWith(path)) {
          return Response.json(null);
        }
        calls.push(`${request.method} ${pathname}`);
        if (
          request.method === "POST" &&
          pathname === `${path}/${selected.id}/revoke`
        ) {
          revoked = true;
          throw new TypeError("Revocation response lost");
        }
        return Response.json(
          revoked
            ? ({
                ...history,
                items: [
                  {
                    ...selected,
                    linkStatus: "revoked",
                    revokedAt: "2026-03-01T10:00:00Z",
                  },
                ],
              } satisfies InvoiceSends)
            : history,
        );
      },
      { preconnect: originalFetch.preconnect },
    );
    client.setQueryData(invoiceSendsInfiniteOptions(scope).queryKey, {
      pages: [history],
      pageParams: [undefined],
    });
    render(
      <QueryClientProvider client={client}>
        <AuthenticatedUserProvider
          user={{
            activeOrganizationId: "invoice-org",
            id: scope.userId,
            email: "member@example.test",
            name: "Member",
            image: null,
            preferredName: null,
            timezoneId: "UTC",
            wordEditShortcut: null,
          }}
        >
          <IntlProvider locale="en" messages={messages} timeZone="UTC">
            <FormattingProvider locale="en" timeZone="UTC">
              <InvoiceHistory
                workspaceId={scope.workspaceId}
                invoiceId={scope.invoiceId}
              />
            </FormattingProvider>
          </IntlProvider>
        </AuthenticatedUserProvider>
      </QueryClientProvider>,
    );
    const revoke = { name: messages.billing.invoices.sending.revoke };
    const trigger = await screen.findByRole("button", revoke);
    expect(
      screen.queryByRole("button", {
        name: messages.billing.invoices.sending.sendAgain,
      }) !== null,
    ).toBe(canSend);
    fireEvent.click(trigger);
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", revoke));
    await screen.findByText(
      messages.billing.invoices.sending.linkStatus.revoked,
    );
    expect(screen.queryByRole("button", revoke)).toBeNull();
    expect(calls).toEqual([
      `POST ${path}/${selected.id}/revoke`,
      `GET ${path}`,
    ]);
  },
);

const SendingInvoice = ({
  workspaceId,
  invoiceId,
  onClose,
}: {
  workspaceId: string;
  invoiceId: string;
  onClose: () => void;
}) => {
  const admission = useCallerFeatureAdmission(CALLER_FEATURE.invoiceLinks);
  return admission === undefined ? null : (
    // Not modal: these tests read the history behind it too.
    <Dialog modal={false} open>
      <DialogPopup>
        <SendInvoiceForm
          admission={admission}
          invoiceId={invoiceId}
          invoiceNumber="2026-1"
          onClose={onClose}
          recipients={null}
          workspaceId={workspaceId}
        />
      </DialogPopup>
    </Dialog>
  );
};

const renderSending = (
  client: InstanceType<typeof QueryClient>,
  scope: { workspaceId: string; invoiceId: string; userId: string },
  onClose: () => void,
) =>
  render(
    <QueryClientProvider client={client}>
      <AuthenticatedUserProvider
        user={{
          activeOrganizationId: "invoice-org",
          id: scope.userId,
          email: "member@example.test",
          name: "Member",
          image: null,
          preferredName: null,
          timezoneId: "UTC",
          wordEditShortcut: null,
        }}
      >
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <InvoiceHistory
              workspaceId={scope.workspaceId}
              invoiceId={scope.invoiceId}
            />
            <SendingInvoice
              workspaceId={scope.workspaceId}
              invoiceId={scope.invoiceId}
              onClose={onClose}
            />
          </FormattingProvider>
        </IntlProvider>
      </AuthenticatedUserProvider>
    </QueryClientProvider>,
  );

test.each([{ outcome: "sent" }, { outcome: "refused" }])(
  "sending an invoice adds it to the open history ($outcome)",
  async ({ outcome }) => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    clients.push(client);
    const scope = {
      workspaceId: "019086ce-4321-7000-8000-000000000001",
      invoiceId: "019086ce-4321-7000-8000-000000000002",
      userId: "invoice-member",
    };
    client.setQueryData(
      organizationSettingsOptions({
        organizationId: "invoice-org",
        userId: scope.userId,
      }).queryKey,
      settingsWith(true),
    );
    client.setQueryData(rootKeys.session, {
      user: { id: scope.userId },
      session: { activeOrganizationId: "invoice-org" },
    });
    const path = `/v1/invoices/${scope.workspaceId}/${scope.invoiceId}/sends`;
    let sent = false;
    let posts = 0;
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        if (new URL(request.url).pathname !== path) {
          return Response.json(null);
        }
        if (request.method === "POST") {
          posts += 1;
          if (outcome === "refused") {
            return Response.json({ message: "Refused" }, { status: 409 });
          }
          sent = true;
          return Response.json({ failedRecipients: [] });
        }
        return Response.json({
          defaultRecipients: ["recipient@example.test"],
          replyTo: null,
          nextCursor: null,
          limit: 20,
          items: sent
            ? [
                {
                  id: toSafeId<"invoiceSend">(
                    "019086ce-4321-7000-8000-000000000003",
                  ),
                  recipients: ["recipient@example.test"],
                  failedRecipients: [],
                  message: null,
                  replyTo: "sender@example.test",
                  language: "en",
                  deliveryStatus: "delivered",
                  linkStatus: "active",
                  sentBy: null,
                  createdAt: "2026-01-01T00:00:00Z",
                  expiresAt: "2027-01-01T00:00:00Z",
                  revokedAt: null,
                  firstViewedAt: null,
                },
              ]
            : [],
        } satisfies InvoiceSends);
      },
      { preconnect: originalFetch.preconnect },
    );
    let closed = 0;
    renderSending(client, scope, () => {
      closed += 1;
    });
    const named = {
      name: messages.billing.invoices.sending.title.replace(
        "{number}",
        "2026-1",
      ),
    };
    // The dialog has its name before the form's defaults are read.
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByRole("dialog", named)).toBeDefined();
    const linkStatus = messages.billing.invoices.sending.linkStatus.active;
    const send = await screen.findByRole("button", {
      name: messages.billing.invoices.send,
    });
    const form = messages.billing.invoices.sending;
    screen.getByRole("textbox", { name: form.recipients });
    screen.getByRole("textbox", { name: form.message });
    expect(screen.getByRole("dialog", named)).toBeDefined();
    expect(screen.queryByText(linkStatus)).toBeNull();
    fireEvent.click(send);
    await waitFor(() => expect(posts).toBe(1));
    if (outcome === "sent") {
      await screen.findByText(linkStatus);
      expect(closed).toBe(1);
      return;
    }
    await waitFor(() =>
      expect(
        screen
          .getByRole("button", { name: messages.billing.invoices.send })
          .hasAttribute("disabled"),
      ).toBe(false),
    );
    expect(closed).toBe(0);
    expect(screen.queryByText(linkStatus)).toBeNull();
  },
);

test("an invoice still being sent cannot be sent again from a reopened dialog", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  clients.push(client);
  const scope = {
    workspaceId: "019086ce-4321-7000-8000-000000000001",
    invoiceId: "019086ce-4321-7000-8000-000000000002",
    userId: "invoice-member",
  };
  client.setQueryData(
    organizationSettingsOptions({
      organizationId: "invoice-org",
      userId: scope.userId,
    }).queryKey,
    settingsWith(true),
  );
  client.setQueryData(rootKeys.session, {
    user: { id: scope.userId },
    session: { activeOrganizationId: "invoice-org" },
  });
  const path = `/v1/invoices/${scope.workspaceId}/${scope.invoiceId}/sends`;
  const reply = Promise.withResolvers<Response>();
  let posts = 0;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (new URL(request.url).pathname !== path) {
        return Response.json(null);
      }
      if (request.method === "POST") {
        posts += 1;
        return await reply.promise;
      }
      return Response.json({
        defaultRecipients: ["recipient@example.test"],
        replyTo: null,
        nextCursor: null,
        limit: 20,
        items: [],
      } satisfies InvoiceSends);
    },
    { preconnect: originalFetch.preconnect },
  );
  let closed = 0;
  const open = () =>
    renderSending(client, scope, () => {
      closed += 1;
    });
  const findSend = async () =>
    await screen.findByRole("button", { name: messages.billing.invoices.send });

  const first = open();
  fireEvent.click(await findSend());
  await waitFor(() => expect(posts).toBe(1));
  first.unmount();

  open();
  const send = await findSend();
  expect(send.getAttribute("aria-busy")).toBe("true");
  const form = send.closest("form") ?? panic("Send form is missing");
  fireEvent.submit(form);
  reply.resolve(Response.json({ failedRecipients: [] }));

  await waitFor(() => expect(send.hasAttribute("aria-busy")).toBe(false));
  expect(posts).toBe(1);
  expect(closed).toBe(0);
});

test("a send retried after a lost reply shows and keeps the first send, and the next one is new", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  clients.push(client);
  const scope = {
    workspaceId: "019086ce-4321-7000-8000-000000000001",
    invoiceId: "019086ce-4321-7000-8000-000000000002",
    userId: "invoice-member",
  };
  client.setQueryData(
    organizationSettingsOptions({
      organizationId: "invoice-org",
      userId: scope.userId,
    }).queryKey,
    settingsWith(true),
  );
  client.setQueryData(rootKeys.session, {
    user: { id: scope.userId },
    session: { activeOrganizationId: "invoice-org" },
  });
  const path = `/v1/invoices/${scope.workspaceId}/${scope.invoiceId}/sends`;
  const requestIds: string[] = [];
  // The server's part: one stored send, and one email, per request id.
  const stored = new Set<string>();
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (new URL(request.url).pathname !== path) {
        return Response.json(null);
      }
      if (request.method === "POST") {
        const { requestId } = v.parse(
          v.object({ requestId: v.string() }),
          await request.json(),
        );
        requestIds.push(requestId);
        stored.add(requestId);
        if (requestIds.length === 1) {
          throw new TypeError("Send response lost");
        }
        return Response.json({ id: requestId, failedRecipients: [] });
      }
      return Response.json({
        defaultRecipients: ["recipient@example.test"],
        replyTo: null,
        nextCursor: null,
        limit: 20,
        items: [...stored].map((id) => ({
          id: toSafeId<"invoiceSend">(id),
          recipients: ["recipient@example.test"],
          failedRecipients: [],
          message: null,
          replyTo: "sender@example.test",
          language: "en" as const,
          deliveryStatus: "delivered" as const,
          linkStatus: "active" as const,
          sentBy: null,
          createdAt: "2026-01-01T00:00:00Z",
          expiresAt: "2027-01-01T00:00:00Z",
          revokedAt: null,
          firstViewedAt: null,
        })),
      } satisfies InvoiceSends);
    },
    { preconnect: originalFetch.preconnect },
  );
  let closed = 0;
  const open = () =>
    renderSending(client, scope, () => {
      closed += 1;
    });
  const clickSend = async () => {
    const send = await screen.findByRole("button", {
      name: messages.billing.invoices.send,
    });
    await waitFor(() => expect(send.hasAttribute("disabled")).toBe(false));
    fireEvent.click(send);
  };
  open();
  await clickSend();
  const recorded = await screen.findByRole("status");
  expect(recorded.textContent).toContain("recipient@example.test");
  expect(closed).toBe(0);

  await clickSend();
  await waitFor(() => expect(closed).toBe(1));
  expect(requestIds).toHaveLength(2);
  expect(requestIds.at(1)).toBe(requestIds.at(0));
  expect(stored.size).toBe(1);

  await clickSend();
  await waitFor(() => expect(closed).toBe(2));
  expect(stored.size).toBe(2);
});

test("a send whose outcome is unknown says so in the open form, and only the next click is a new send", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  clients.push(client);
  const scope = {
    workspaceId: "019086ce-4321-7000-8000-000000000001",
    invoiceId: "019086ce-4321-7000-8000-000000000002",
    userId: "invoice-member",
  };
  client.setQueryData(
    organizationSettingsOptions({
      organizationId: "invoice-org",
      userId: scope.userId,
    }).queryKey,
    settingsWith(true),
  );
  client.setQueryData(rootKeys.session, {
    user: { id: scope.userId },
    session: { activeOrganizationId: "invoice-org" },
  });
  const path = `/v1/invoices/${scope.workspaceId}/${scope.invoiceId}/sends`;
  const requestIds: string[] = [];
  // The server's part: one stored send, and one email, per request id.
  const stored = new Set<string>();
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (new URL(request.url).pathname !== path) {
        return Response.json(null);
      }
      if (request.method === "POST") {
        const { requestId } = v.parse(
          v.object({ requestId: v.string() }),
          await request.json(),
        );
        requestIds.push(requestId);
        stored.add(requestId);
        if (requestIds.length === 1) {
          throw new TypeError("Send response lost");
        }
        if (requestIds.length === 2) {
          return Response.json(
            { code: "invoice_send_outcome_unknown", message: "Unknown" },
            { status: 409 },
          );
        }
        return Response.json({ id: requestId, failedRecipients: [] });
      }
      return Response.json({
        defaultRecipients: ["recipient@example.test"],
        replyTo: null,
        nextCursor: null,
        limit: 20,
        items: [...stored].map((id) => ({
          id: toSafeId<"invoiceSend">(id),
          recipients: ["recipient@example.test"],
          failedRecipients: [],
          message: null,
          replyTo: "sender@example.test",
          language: "en" as const,
          deliveryStatus: "pending" as const,
          linkStatus: "pending" as const,
          sentBy: null,
          createdAt: "2026-01-01T00:00:00Z",
          expiresAt: "2027-01-01T00:00:00Z",
          revokedAt: null,
          firstViewedAt: null,
        })),
      } satisfies InvoiceSends);
    },
    { preconnect: originalFetch.preconnect },
  );
  let closed = 0;
  const open = () =>
    renderSending(client, scope, () => {
      closed += 1;
    });
  const clickSend = async () => {
    const send = await screen.findByRole("button", {
      name: messages.billing.invoices.send,
    });
    await waitFor(() => expect(send.hasAttribute("disabled")).toBe(false));
    fireEvent.click(send);
  };
  open();
  await clickSend();
  const recorded = await screen.findByRole("status");
  expect(recorded.textContent).toContain("recipient@example.test");
  expect(closed).toBe(0);

  await clickSend();
  const notice = await screen.findByRole("alert");
  expect(notice.textContent).toBe(
    messages.billing.invoices.sending.outcomeUnknown,
  );
  expect(closed).toBe(0);
  expect(requestIds.at(1)).toBe(requestIds.at(0));
  expect(screen.queryByRole("status") === null).toBe(false);

  await clickSend();
  await waitFor(() => expect(closed).toBe(1));
  expect(requestIds).toHaveLength(3);
  expect(stored.size).toBe(2);
});

test.each([{ outcome: "lost" }, { outcome: "unknown" }] as const)(
  "a send that fails after its dialog closed is told at once and kept for the next dialog ($outcome)",
  async ({ outcome }) => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    clients.push(client);
    const scope = {
      workspaceId: "019086ce-4321-7000-8000-000000000001",
      invoiceId: "019086ce-4321-7000-8000-000000000002",
      userId: "invoice-member",
    };
    client.setQueryData(
      organizationSettingsOptions({
        organizationId: "invoice-org",
        userId: scope.userId,
      }).queryKey,
      settingsWith(true),
    );
    client.setQueryData(rootKeys.session, {
      user: { id: scope.userId },
      session: { activeOrganizationId: "invoice-org" },
    });
    const path = `/v1/invoices/${scope.workspaceId}/${scope.invoiceId}/sends`;
    const reply = Promise.withResolvers<Response>();
    const requestIds: string[] = [];
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        if (new URL(request.url).pathname !== path) {
          return Response.json(null);
        }
        if (request.method === "POST") {
          const { requestId } = v.parse(
            v.object({ requestId: v.string() }),
            await request.json(),
          );
          requestIds.push(requestId);
          return requestIds.length === 1
            ? await reply.promise
            : Response.json({ id: requestId, failedRecipients: [] });
        }
        return Response.json({
          defaultRecipients: ["recipient@example.test"],
          replyTo: null,
          nextCursor: null,
          limit: 20,
          items: [],
        } satisfies InvoiceSends);
      },
      { preconnect: originalFetch.preconnect },
    );
    const { outcomeUnknown } = messages.billing.invoices.sending;
    const findSend = async () =>
      await screen.findByRole("button", {
        name: messages.billing.invoices.send,
      });
    let closed = 0;
    const open = () =>
      renderSending(client, scope, () => {
        closed += 1;
      });
    const toast = spyOn(stellaToast, "add").mockReturnValue("notice");
    try {
      const first = open();
      fireEvent.click(await findSend());
      await waitFor(() => expect(requestIds).toHaveLength(1));
      // The whole page is left, not only its dialog.
      first.unmount();
      if (outcome === "lost") {
        reply.reject(new TypeError("Send response lost"));
      } else {
        reply.resolve(
          Response.json(
            { code: "invoice_send_outcome_unknown", message: "Unknown" },
            { status: 409 },
          ),
        );
      }
      await waitFor(() =>
        expect(toast).toHaveBeenCalledWith(
          expect.objectContaining(
            outcome === "lost"
              ? {
                  title: messages.billing.invoices.sending.failed,
                  description: messages.common.networkError,
                }
              : { title: outcomeUnknown },
          ),
        ),
      );

      const second = open();
      const send = await findSend();
      await waitFor(() => expect(send.hasAttribute("aria-busy")).toBe(false));
      expect(screen.queryAllByRole("alert").map((e) => e.textContent)).toEqual(
        outcome === "unknown" ? [outcomeUnknown] : [],
      );
      fireEvent.click(send);
      await waitFor(() => expect(closed).toBe(1));
      expect(requestIds).toHaveLength(2);
      // Only an answered request makes room for a new one.
      expect(requestIds.at(1) === requestIds.at(0)).toBe(outcome === "lost");

      second.unmount();
      open();
      await findSend();
      expect(screen.queryAllByRole("alert").length).toBe(0);
    } finally {
      toast.mockRestore();
    }
  },
);
