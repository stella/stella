import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/chat" });

const LISTED = "00000000-0000-4000-8000-000000000001";
const ENDED = "00000000-0000-4000-8000-000000000002";

const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: string | URL | Request) => {
    await Promise.resolve();
    const url = new URL(input instanceof Request ? input.url : String(input));
    return url.pathname.endsWith("/workspaces/navigation")
      ? Response.json({
          items: [],
          nextCursor: null,
          workspaces: [
            {
              id: LISTED,
              name: "Lease review",
              lastActivityAt: "2026-11-01T12:00:00.000Z",
            },
          ],
          features: { timeBilling: false },
        })
      : Response.json({ message: "" }, { status: 404 });
  },
  { preconnect: originalFetch.preconnect },
);

const { act, cleanup, renderHook, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { inspectorScopeKey } =
  await import("@/components/inspector/inspector-broadcast");
const { useInspectorTabsStore } =
  await import("@/components/inspector/inspector-tabs-store");
const { useCloseEndedMatterTabs } =
  await import("@/components/inspector/use-close-ended-matter-tabs");

const SCOPE = { organizationId: "organization", userId: "user" };

afterEach(async () => {
  await act(async () => cleanup());
  useInspectorTabsStore.setState({
    activeId: null,
    attachedScopeKey: null,
    reviveSuggestion: null,
    tabs: [],
  });
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

/** Opens a document at full width and closes it, which offers it again. */
const closeDocumentOf = (workspaceId: string) => {
  const store = useInspectorTabsStore.getState();
  const id = `field-of-${workspaceId}`;
  store.openFile({
    id,
    entityId: `entity-of-${workspaceId}`,
    label: "Contract.pdf",
    fileName: "Contract.pdf",
    mimeType: "application/pdf",
    metadataLane: "expanded",
    pdfFileId: null,
    propertyId: "property",
    workspaceId,
  });
  store.closeTab(id, { suggestRevive: true });
};

test.each([
  { matter: "a matter closed to the reader", workspaceId: ENDED, kept: false },
  { matter: "an open matter", workspaceId: LISTED, kept: true },
])(
  "the last closed document of $matter is offered again: $kept",
  async ({ workspaceId, kept }) => {
    closeDocumentOf(workspaceId);
    useInspectorTabsStore.setState({
      attachedScopeKey: inspectorScopeKey(SCOPE),
    });
    const { reviveSuggestion, tabs } = useInspectorTabsStore.getState();
    expect(tabs).toEqual([]);
    expect(reviveSuggestion?.label).toBe("Contract.pdf");

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    renderHook(
      () => {
        useCloseEndedMatterTabs(SCOPE);
      },
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
      },
    );

    await waitFor(() => {
      expect(client.getQueryCache().getAll()).not.toEqual([]);
      expect(client.isFetching()).toBe(0);
      expect(useInspectorTabsStore.getState().reviveSuggestion !== null).toBe(
        kept,
      );
    });
    client.clear();
  },
);

test("matters the member's other organization left open are not checked in this one", async () => {
  closeDocumentOf(ENDED);
  const other = { ...SCOPE, organizationId: "other-organization" };
  useInspectorTabsStore.setState({
    attachedScopeKey: inspectorScopeKey(other),
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  renderHook(() => useCloseEndedMatterTabs(SCOPE), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
  const offered = () => useInspectorTabsStore.getState().reviveSuggestion;

  // This organization lists no such matter, so asking it would close the tab.
  expect(client.isFetching()).toBe(0);
  expect(offered()?.label).toBe("Contract.pdf");

  // Attached, the same matter is checked.
  act(() =>
    useInspectorTabsStore.setState({
      attachedScopeKey: inspectorScopeKey(SCOPE),
    }),
  );
  await waitFor(() => expect(offered()).toBeNull());
  client.clear();
});
