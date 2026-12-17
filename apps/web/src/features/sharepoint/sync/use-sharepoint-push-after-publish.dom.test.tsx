import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import type { Microsoft365Capability } from "@stll/api-contract/microsoft365";
import {
  SHAREPOINT_FILE_LINK_MODE,
  SHAREPOINT_FILE_LINK_STATUS,
  SHAREPOINT_REFUSAL_CODE,
  SHAREPOINT_SYNC_AVAILABILITY,
} from "@stll/api-contract/sharepoint";
import { SHAREPOINT_ACCESS_POLICY } from "@stll/api-contract/sharepoint-access";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json" with { type: "json" };

GlobalRegistrator.register({
  url: "http://localhost:3000/workspaces/matter-fixture",
});
const originalFetch = globalThis.fetch;
const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { stellaToast } = await import("@stll/ui/toast");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { useSharepointPushAfterPublish } =
  await import("./use-sharepoint-push-after-publish");

afterEach(async () => {
  await act(async () => cleanup());
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const WORKSPACE_ID = "matter-fixture";
const ENTITY_ID = "019a0000-0000-7000-8000-000000000003";
const PUBLISH = "Publish";
const WRITE_GRANT: Microsoft365Capability[] = ["files.read", "files.readwrite"];

const Editor = () => {
  const { pushPublishedVersion } = useSharepointPushAfterPublish({
    workspaceId: WORKSPACE_ID,
    entityId: ENTITY_ID,
  });
  return (
    <button onClick={() => pushPublishedVersion(() => undefined)} type="button">
      {PUBLISH}
    </button>
  );
};

/**
 * An editor who granted Microsoft file writes, on a synced document, in an
 * organization that lets members grant `enabledCapabilities`. The push
 * answers as the API does: refused while the organization does not allow
 * saving.
 */
const mount = (enabledCapabilities: Microsoft365Capability[]) => {
  const pushes: string[] = [];
  let linkReads = 0;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const { pathname } = new URL(new Request(input, init).url);
      if (pathname.endsWith("/sharepoint/connection")) {
        return Response.json({
          connection: {
            id: "connection",
            status: "connected",
            scope: "Files.ReadWrite.All",
            capabilities: WRITE_GRANT,
            accountLabel: "lawyer@example.test",
            expiresAt: null,
            lastUsedAt: null,
            createdAt: "2026-10-01T09:00:00Z",
          },
          enabledCapabilities,
          sync: SHAREPOINT_SYNC_AVAILABILITY.available,
          accessPolicy: SHAREPOINT_ACCESS_POLICY.off,
        });
      }
      if (pathname.endsWith(`/sharepoint/links/${WORKSPACE_ID}/${ENTITY_ID}`)) {
        linkReads += 1;
        return Response.json({
          link: {
            entityId: ENTITY_ID,
            driveId: "b!engagementLetters",
            itemId: "01LETTER",
            webUrl: "https://contoso.sharepoint.com/Engagement%20letter.docx",
            mode: SHAREPOINT_FILE_LINK_MODE.synced,
            syncUserId: "user",
            status: SHAREPOINT_FILE_LINK_STATUS.inSync,
            seenAt: "2026-12-01T09:00:00Z",
            observedAt: "2026-12-07T09:00:00Z",
            failureCode: null,
          },
        });
      }
      if (pathname.endsWith("/push")) {
        pushes.push(pathname);
        return enabledCapabilities.includes("files.readwrite")
          ? Response.json({ result: "pushed", link: null })
          : Response.json(
              {
                code: SHAREPOINT_REFUSAL_CODE.writeNotGranted,
                message: "Microsoft capability is not enabled",
              },
              { status: 403 },
            );
      }
      return Response.json(
        { message: `Unexpected request: ${pathname}` },
        { status: 500 },
      );
    },
    { preconnect: () => undefined },
  );
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  render(
    <QueryClientProvider client={queryClient}>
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
          <Editor />
        </AuthenticatedUserProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  return { pushes, linkReads: () => linkReads, queryClient };
};

/** Publishes, then lets the push plan and any push it starts settle. */
const publish = async (server: ReturnType<typeof mount>) => {
  fireEvent.click(screen.getByRole("button", { name: PUBLISH }));
  await waitFor(() => expect(server.linkReads()).toBe(1));
  await waitFor(() => expect(server.queryClient.isMutating()).toBe(0));
  await act(async () => undefined);
};

test("a write grant that outlives the organization's permission to save pushes nothing and reports nothing", async () => {
  const toasts = spyOn(stellaToast, "add").mockImplementation(() => "toast");
  try {
    const server = mount(["files.read"]);

    await publish(server);

    expect(toasts).not.toHaveBeenCalled();
    expect(server.pushes).toEqual([]);
  } finally {
    toasts.mockRestore();
  }
});

test("an editor whose organization allows saving writes the version back", async () => {
  const toasts = spyOn(stellaToast, "add").mockImplementation(() => "toast");
  try {
    const server = mount(WRITE_GRANT);

    await publish(server);

    await waitFor(() => expect(server.pushes).toHaveLength(1));
    expect(toasts).not.toHaveBeenCalled();
  } finally {
    toasts.mockRestore();
  }
});
