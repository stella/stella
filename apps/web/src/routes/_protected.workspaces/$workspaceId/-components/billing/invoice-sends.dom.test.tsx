import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { parseTimeZoneId } from "@stll/time";

import messages from "@/i18n/langs/en.json";
import type { InvoiceSends } from "@/lib/workspaces/queries/invoices";
import type { OrganizationSettings } from "@/queries/organization-settings";

GlobalRegistrator.register({ url: "http://localhost:3000" });
const originalFetch = globalThis.fetch;
const { cleanup, fireEvent, render, screen, within } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { invoiceSendsInfiniteOptions } =
  await import("@/lib/workspaces/queries/invoices");
const { toSafeId } = await import("@/lib/safe-id");
const { useCallerFeatureAdmission } =
  await import("@/lib/organization/feature-access/access");
const { CALLER_FEATURE } =
  await import("@/lib/organization/feature-access/surfaces");
const { organizationSettingsOptions } =
  await import("@/queries/organization-settings");

const { rootKeys } = await import("@/lib/auth-query-options");
const { InvoiceSendsSection } = await import("./invoice-sends");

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
      {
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
      } satisfies OrganizationSettings,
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
