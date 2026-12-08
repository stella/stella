import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import { CAPABILITY_REQUEST_HEADER } from "@stll/api-contract/capability-request";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { parseTimeZoneId } from "@stll/time";

import type { PersistedChatMessage } from "@/components/chat/chat-ui-tools";
import type { SampleCaseLoad } from "@/features/avt/types";
import { APIError, unwrapApiResponse } from "@/lib/errors/api";
import { toSafeId } from "@/lib/safe-id";
import type { InvoiceSends } from "@/lib/workspaces/queries/invoices";
import type { AvtWorkspaceView } from "@/lib/workspaces/view-layout";
import type { OrganizationSettings } from "@/queries/organization-settings";

GlobalRegistrator.register({ url: "http://localhost:3000" });
const { act, cleanup, fireEvent, render, renderHook, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { MessageExportMenu } =
  await import("@/components/chat/message-export-menu");
const { LoadSampleCaseButton } =
  await import("@/features/avt/load-sample-case-button");
const { roleOptions } = await import("@/lib/auth-queries");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { viewsOptions } = await import("@/lib/workspaces/queries/views");
const { api } = await import("@/lib/api");
const { invoiceSendsOptions } =
  await import("@/lib/workspaces/queries/invoices");
const { SendInvoiceForm } =
  await import("@/routes/_protected.workspaces/$workspaceId/-components/billing/invoice-sends");
const { useCallerFeatureAdmission } =
  await import("@/lib/organization/feature-access/access");
const { CALLER_FEATURE } =
  await import("@/lib/organization/feature-access/surfaces");
const { organizationSettingsOptions } =
  await import("@/queries/organization-settings");
const { createMemory } = await import("@/lib/memory-api");
const { useCreateWorkspace } = await import("@/lib/workspaces/mutations");
const { useIdempotentSubmit } =
  await import("@/lib/idempotency/use-idempotent-submit");
const messages = (await import("@/i18n/langs/en.json")).default;
const originalFetch = globalThis.fetch;
const clients: InstanceType<typeof QueryClient>[] = [];

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  for (const client of clients.splice(0)) {
    client.clear();
  }
});
afterAll(unregisterDomEnvironment);

const wrapper = ({ children }: { children: ReactNode }) => (
  <IntlProvider locale="en" messages={messages}>
    {children}
  </IntlProvider>
);

test("a replay-enabled create retains its key after a lost response and changes it after success", async () => {
  const requests: Request[] = [];
  const documentTypeId = "00000000-0000-4000-8000-000000000031";
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      requests.push(request);
      if (requests.length === 1) {
        throw new TypeError("Response lost after document type creation");
      }
      return Response.json({ id: documentTypeId });
    },
    { preconnect: originalFetch.preconnect },
  );
  const { result } = renderHook(useIdempotentSubmit);
  const body = { label: "Review document" };
  const submit = async () =>
    await result.current.run({
      body,
      operation: "document-types.create",
      send: async (values, request) =>
        unwrapApiResponse(await api["document-types"].post(values, request)),
    });
  const failed = await submit().then(
    () => null,
    (error: unknown) => error,
  );
  expect(failed).toBeInstanceOf(APIError);
  expect(failed).toMatchObject({ status: 0, transportKind: "network" });
  expect(await submit()).toMatchObject({ id: documentTypeId });
  const keys = requests.map((request) =>
    request.headers.get("Idempotency-Key"),
  );
  expect(keys.at(0)).toBeString();
  expect(keys.at(1)).toBe(keys.at(0));
  expect(requests.map((request) => new URL(request.url).pathname)).toEqual([
    "/v1/document-types",
    "/v1/document-types",
  ]);
  expect(await submit()).toMatchObject({ id: documentTypeId });
  expect(requests.at(2)?.headers.get("Idempotency-Key")).not.toBe(keys.at(0));
});

test("memory creation omits the replay key", async () => {
  const requests: Request[] = [];
  const memoryId = "00000000-0000-4000-8000-000000000032";
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      requests.push(request);
      return Response.json({ id: memoryId });
    },
    { preconnect: originalFetch.preconnect },
  );

  expect(
    await createMemory({
      content: "Use numbered paragraphs.",
      kind: "preference",
      scope: "user",
    }),
  ).toMatchObject({ id: memoryId });
  expect(requests).toHaveLength(1);
  expect(new URL(requests.at(0)?.url ?? "").pathname).toBe("/v1/memories");
  expect(requests.at(0)?.headers.get("Idempotency-Key")).toBeNull();
});

test("a matter creation caller with a generated identity sends no replay key", async () => {
  const requests: Request[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      requests.push(request);
      return Response.json({ created: true });
    },
    { preconnect: originalFetch.preconnect },
  );
  const client = new QueryClient();
  clients.push(client);
  const { result } = renderHook(useCreateWorkspace, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
  await act(async () => {
    await result.current.mutateAsync({ name: "Review matter" });
  });
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  expect(requests).toHaveLength(1);
  expect(new URL(requests.at(0)?.url ?? "").pathname).toBe("/v1/workspaces");
  expect(requests.at(0)?.headers.get("Idempotency-Key")).toBeNull();
  expect(await requests.at(0)?.json()).toMatchObject({
    id: result.current.data?.id,
    name: "Review matter",
  });
});

test("the real message export callback downloads successfully without a replay key", async () => {
  const requests: Request[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      requests.push(request);
      return new URL(request.url).pathname === "/export.docx"
        ? new Response("exported document")
        : Response.json({
            downloadUrl: "https://download.example.test/export.docx",
            fileName: "answer.docx",
          });
    },
    { preconnect: originalFetch.preconnect },
  );
  const objectUrl = spyOn(URL, "createObjectURL").mockReturnValue(
    "blob:export",
  );
  const revoke = spyOn(URL, "revokeObjectURL").mockImplementation(
    () => undefined,
  );
  const click = spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(
    () => undefined,
  );
  const closed: boolean[] = [];
  const message = {
    id: "00000000-0000-4000-8000-000000000001",
    role: "assistant",
    parts: [{ type: "text", content: "Reviewed agreement." }],
  } satisfies PersistedChatMessage;
  const anchor = document.createElement("button");
  document.body.append(anchor);
  try {
    const view = render(
      <MessageExportMenu
        anchor={anchor}
        open
        onOpenChange={(open) => {
          closed.push(open);
        }}
        threadRef={{
          scope: "global",
          threadId: toSafeId<"chatThread">(
            "00000000-0000-4000-8000-000000000002",
          ),
        }}
        message={message}
      />,
      { wrapper },
    );
    fireEvent.click(
      await waitFor(() =>
        view.getByRole("button", { name: messages.common.export.title }),
      ),
    );
    await waitFor(() => expect(closed).toContain(false));
    expect(requests.map((request) => new URL(request.url).pathname)).toEqual([
      "/v1/chat/threads/00000000-0000-4000-8000-000000000002/export",
      "/export.docx",
    ]);
    expect(requests.at(0)?.headers.get("Idempotency-Key")).toBeNull();
    expect(await requests.at(0)?.json()).toMatchObject({
      messageId: message.id,
      format: "docx",
    });
    expect(click).toHaveBeenCalledTimes(1);
  } finally {
    objectUrl.mockRestore();
    revoke.mockRestore();
    click.mockRestore();
    anchor.remove();
  }
});

test("the real sample-case callback creates its sample and opens the list without replay headers", async () => {
  const requests: Request[] = [];
  const workspaceId = "00000000-0000-4000-8000-000000000011";
  const sample = {
    listId: toSafeId<"legalList">("00000000-0000-4000-8000-000000000012"),
    documentEntityId: toSafeId<"entity">(
      "00000000-0000-4000-8000-000000000013",
    ),
    fileFieldId: toSafeId<"field">("00000000-0000-4000-8000-000000000014"),
  } satisfies SampleCaseLoad;
  const view = {
    version: 1,
    id: "00000000-0000-4000-8000-000000000015",
    name: "Verification",
    position: 0,
    createdAt: "2026-10-01T12:00:00Z",
    layout: {
      version: 1,
      type: "avt",
      filters: [],
      sorts: [],
      hiddenProperties: [],
      calculations: [],
      listId: null,
    },
  } satisfies AvtWorkspaceView;
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      requests.push(request);
      return Response.json(
        new URL(request.url).pathname.endsWith("sample-case")
          ? sample
          : { ...view, layout: { ...view.layout, listId: sample.listId } },
      );
    },
    { preconnect: originalFetch.preconnect },
  );
  const client = new QueryClient({
    defaultOptions: {
      queries: { enabled: false, retry: false },
      mutations: { retry: false },
    },
  });
  clients.push(client);
  client.setQueryData(viewsOptions(workspaceId).queryKey, [view]);
  client.setQueryData(roleOptions.queryKey, "owner");
  const rendered = render(
    <IntlProvider locale="en" messages={messages}>
      <QueryClientProvider client={client}>
        <AuthenticatedUserProvider
          user={{
            activeOrganizationId: "org-test",
            email: "reviewer@example.test",
            id: "user-test",
            image: null,
            name: "Reviewer",
            preferredName: null,
            timezoneId: "Europe/Prague",
            wordEditShortcut: null,
          }}
        >
          <LoadSampleCaseButton view={view} workspaceId={workspaceId} />
        </AuthenticatedUserProvider>
      </QueryClientProvider>
    </IntlProvider>,
  );
  const loadButton = rendered.getByRole("button", {
    name: messages.avt.view.loadSample,
  });
  fireEvent.click(loadButton);
  await waitFor(() => expect(requests).toHaveLength(2));
  await waitFor(() => expect(loadButton.hasAttribute("disabled")).toBe(false));
  expect(requests).toHaveLength(2);
  expect(new URL(requests.at(0)?.url ?? "").pathname).toBe(
    `/v1/lists/${workspaceId}/sample-case`,
  );
  for (const request of requests) {
    expect(request.headers.get("Idempotency-Key")).toBeNull();
  }
  expect(await requests.at(1)?.json()).toMatchObject({
    layout: { listId: sample.listId },
  });
});

test("the real invoice send form sends its capability request without an idempotency key", async () => {
  const requests: Request[] = [];
  const workspaceId = "00000000-0000-4000-8000-000000000041";
  const invoiceId = "00000000-0000-4000-8000-000000000042";
  const userId = "invoice-sender";
  const invoiceEndpoint = api.invoices({
    workspaceId: toSafeId<"workspace">(workspaceId),
  })({ invoiceId: toSafeId<"invoice">(invoiceId) });
  const sent = {
    id: toSafeId<"invoiceSend">("00000000-0000-4000-8000-000000000043"),
    deliveryStatus: "delivered",
    failedRecipients: [],
    replyTo: "sender@example.test",
    expiresAt: "2026-12-01T00:00:00Z",
    invoiceStatus: "sent",
  } satisfies NonNullable<
    Awaited<ReturnType<typeof invoiceEndpoint.sends.post>>["data"]
  >;
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      requests.push(request);
      return Response.json(sent);
    },
    { preconnect: originalFetch.preconnect },
  );
  const client = new QueryClient({
    defaultOptions: {
      queries: { enabled: false, retry: false },
      mutations: { retry: false },
    },
  });
  clients.push(client);
  const history = {
    items: [],
    defaultRecipients: ["recipient@example.test"],
    replyTo: "sender@example.test",
    nextCursor: null,
    limit: 20,
  } satisfies InvoiceSends;
  client.setQueryData(
    invoiceSendsOptions({ workspaceId, invoiceId, userId }).queryKey,
    history,
  );
  client.setQueryData(
    organizationSettingsOptions({ organizationId: "invoice-org", userId })
      .queryKey,
    {
      declaredFeatureIds: ["invoice-links"],
      capabilities: { "invoice-links": { status: "enabled" } },
      deploymentFeatures: { legalLists: false, invoiceLinks: true },
      documentProcessingMode: "off",
      matterNumberPattern: "{year}/{number}",
      documentNamePattern: null,
      matterNumberPadding: 3,
      matterNumberingEnabled: false,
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
  const AdmittedSendInvoiceForm = (
    props: Omit<Parameters<typeof SendInvoiceForm>[0], "admission">,
  ) => {
    const admission = useCallerFeatureAdmission(CALLER_FEATURE.invoiceLinks);
    return admission === undefined ? null : (
      <SendInvoiceForm {...props} admission={admission} />
    );
  };
  let closed = false;
  const view = render(
    <IntlProvider locale="en" messages={messages}>
      <QueryClientProvider client={client}>
        <AuthenticatedUserProvider
          user={{
            activeOrganizationId: "invoice-org",
            email: "sender@example.test",
            id: userId,
            image: null,
            name: "Sender",
            preferredName: null,
            timezoneId: "UTC",
            wordEditShortcut: null,
          }}
        >
          <AdmittedSendInvoiceForm
            workspaceId={workspaceId}
            invoiceId={invoiceId}
            invoiceNumber="INV-41"
            recipients={null}
            onClose={() => {
              closed = true;
            }}
          />
        </AuthenticatedUserProvider>
      </QueryClientProvider>
    </IntlProvider>,
  );
  fireEvent.click(
    view.getByRole("button", { name: messages.billing.invoices.send }),
  );
  await waitFor(() => expect(closed).toBe(true));
  expect(requests).toHaveLength(1);
  const request = requests.at(0);
  expect(request?.method).toBe("POST");
  expect(new URL(request?.url ?? "").pathname).toBe(
    `/v1/invoices/${workspaceId}/${invoiceId}/sends`,
  );
  expect(request?.headers.get("Idempotency-Key")).toBeNull();
  expect(request?.headers.get(CAPABILITY_REQUEST_HEADER)).toBe(
    "invoices.sends.create",
  );
  expect(await request?.json()).toEqual({
    recipients: ["recipient@example.test"],
  });
});
