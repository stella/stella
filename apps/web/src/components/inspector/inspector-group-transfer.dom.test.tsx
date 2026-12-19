import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
const originalFetch = globalThis.fetch;
const copying = Promise.withResolvers<Response>();
const transfers: unknown[] = [];
const reads: string[] = [];
globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (path.endsWith("/copy-to-workspace")) {
      transfers.push(await request.json());
      if (transfers.length === 1) {
        return await copying.promise;
      }
      return Response.json({
        entityId: "copy-id",
        field: { fieldId: "fresh-field" },
      });
    }
    if (path.endsWith("/workspaces")) {
      return Response.json({ workspaces: [] });
    }
    if (path.includes("/copy-id")) {
      reads.push(path);
      return Response.json({
        fields: [
          {
            id: "fresh-field",
            propertyId: "property-1",
            content: {
              version: 1,
              type: "file",
              id: "fresh-file",
              fileName: "Copy.pdf",
              mimeType: "application/pdf",
              sizeBytes: 128,
              encrypted: false,
              sha256Hex: "a".repeat(64),
              pdfFileId: null,
            },
          },
        ],
        name: "Copy",
      });
    }
    return Response.json(null, { status: 401 });
  },
  { preconnect: () => undefined },
);
const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { useInspectorTabsStore } = await import("./inspector-tabs-store");
const { useInspectorGroupTransfer } =
  await import("./inspector-group-transfer");

const client = new QueryClient({
  defaultOptions: { queries: { retry: false } },
});
afterAll(async () => {
  cleanup();
  client.clear();
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const Source = () => {
  const { requestMove, dialog } = useInspectorGroupTransfer();
  return (
    <>
      <button
        type="button"
        onClick={() => requestMove("field-1", "matter:target")}
      >
        {messages.common.next}
      </button>
      {dialog}
    </>
  );
};
const surface = (activeOrganizationId: string) => (
  <QueryClientProvider client={client}>
    <AuthenticatedUserProvider
      user={{
        id: "reader",
        activeOrganizationId,
        email: "reader@example.com",
        image: null,
        name: "Reader",
        preferredName: null,
        timezoneId: "UTC",
        wordEditShortcut: null,
      }}
    >
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <TooltipProvider>
          <Source />
        </TooltipProvider>
      </IntlProvider>
    </AuthenticatedUserProvider>
  </QueryClientProvider>
);

test("returning to an organization starts a fresh transfer even while its previous copy settles", async () => {
  useInspectorTabsStore.getState().openFile({
    id: "field-1",
    entityId: "entity-1",
    label: "Document",
    fileName: "Document.pdf",
    mimeType: "application/pdf",
    pdfFileId: "pdf-1",
    propertyId: "property-1",
    workspaceId: "source",
  });
  const click = async (label: HTMLElement) => {
    await act(async () => {
      fireEvent.click(label);
    });
  };
  const view = render(surface("first"));
  await click(screen.getByText(messages.common.next));
  const copy = () => screen.getByText(messages.inspector.groups.copyIntoMatter);
  const blocked = (label: HTMLElement) =>
    label.closest("button")?.matches(':disabled, [aria-disabled="true"]');
  await click(copy());
  await waitFor(() => expect(transfers).toHaveLength(1));
  expect(blocked(copy())).toBeTrue();
  view.rerender(surface("other"));
  const retained =
    screen.queryByText(messages.inspector.groups.copyIntoMatter) !== null;
  view.rerender(surface("first"));
  await click(screen.getByText(messages.common.next));
  expect(blocked(copy())).toBeFalse();
  const cancel = screen.getByText(messages.common.cancel);
  expect(blocked(cancel)).toBeFalse();
  await click(cancel);
  await waitFor(() =>
    expect(
      screen.queryByText(messages.inspector.groups.copyIntoMatter) === null,
    ).toBeTrue(),
  );
  await click(screen.getByText(messages.common.next));
  await act(async () => {
    copying.resolve(
      Response.json({ entityId: "copy-id", field: { fieldId: "copy-field" } }),
    );
    await copying.promise;
  });
  await waitFor(() => expect(blocked(copy())).toBeFalse());
  expect({ retained, reads }).toEqual({ retained: false, reads: [] });
  expect(transfers).toHaveLength(1);

  await click(copy());
  await waitFor(() =>
    expect(useInspectorTabsStore.getState().activeId).toBe("fresh-field"),
  );
  expect(transfers).toHaveLength(2);
  expect(reads).toEqual(["/v1/entities/target/entity/copy-id"]);
});
