import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import type { Microsoft365Capability } from "@stll/api-contract/microsoft365";
import {
  SHAREPOINT_FILE_LINK_MODE,
  SHAREPOINT_FILE_LINK_STATUS,
  SHAREPOINT_LINK_LAST_CHECK,
  SHAREPOINT_REFUSAL_CODE,
  SHAREPOINT_SYNC_AVAILABILITY,
  type SharepointWriteRunOutcome,
} from "@stll/api-contract/sharepoint";
import { SHAREPOINT_ACCESS_POLICY } from "@stll/api-contract/sharepoint-access";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json" with { type: "json" };

import { sharepointWriteRunServer } from "./sharepoint-write-run.test-support";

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
const { MEMBER_SESSION } =
  await import("@/lib/account/auth-session.test-fixtures");
const { sessionOptions } = await import("@/lib/auth-query-options");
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
const FIRST_VERSION = "019a0000-0000-7000-8000-000000000011";
const SECOND_VERSION = "019a0000-0000-7000-8000-000000000012";
const WRITE_GRANT: Microsoft365Capability[] = ["files.read", "files.readwrite"];

const Editor = ({ published }: { published: () => string }) => {
  const { pushPublishedVersion } = useSharepointPushAfterPublish({
    workspaceId: WORKSPACE_ID,
    entityId: ENTITY_ID,
  });
  return (
    <button
      onClick={() => pushPublishedVersion(published(), () => undefined)}
      type="button"
    >
      {PUBLISH}
    </button>
  );
};

const linkedFile = {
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
  lastCheck: SHAREPOINT_LINK_LAST_CHECK.read,
};

type PushedWrite = { outcome: SharepointWriteRunOutcome; link: unknown };

/**
 * An editor who granted Microsoft file writes, on a synced document, in an
 * organization that lets members grant `enabledCapabilities`. The push
 * answers as the API does: refused while the organization does not allow
 * saving.
 */
const mount = (
  enabledCapabilities: Microsoft365Capability[],
  reply?: () => Promise<PushedWrite | "unknown">,
  published: () => string = () => FIRST_VERSION,
) => {
  const pushes: string[] = [];
  const keys: (string | null)[] = [];
  const bodies: unknown[] = [];
  let linkReads = 0;
  const writeRuns = sharepointWriteRunServer();
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      const ended = writeRuns.read(pathname);
      if (ended !== null) {
        return ended;
      }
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
          link: linkedFile,
        });
      }
      if (pathname.endsWith("/push")) {
        pushes.push(pathname);
        keys.push(request.headers.get("Idempotency-Key"));
        bodies.push(await request.json());
        if (reply) {
          const write = await reply();
          return writeRuns.start(
            write === "unknown"
              ? { status: "unknown" }
              : { status: "completed", ...write },
          );
        }
        return enabledCapabilities.includes("files.readwrite")
          ? writeRuns.start({
              status: "completed",
              outcome: "pushed",
              link: null,
            })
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
  queryClient.setQueryData(sessionOptions.queryKey, {
    user: { ...MEMBER_SESSION.user, id: "user" },
    session: {
      ...MEMBER_SESSION.session,
      userId: "user",
      activeOrganizationId: "organization-fixture",
    },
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
          <Editor published={published} />
        </AuthenticatedUserProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  return { pushes, keys, bodies, linkReads: () => linkReads, queryClient };
};

/** Publishes, then lets the push plan and any push it starts settle. */
const publish = async (server: ReturnType<typeof mount>) => {
  fireEvent.click(screen.getByRole("button", { name: PUBLISH }));
  await waitFor(() => expect(server.linkReads()).toBe(1));
  await waitFor(() => expect(server.queryClient.isMutating()).toBe(0));
  await act(async () => undefined);
};

test("publishing while a prior upload holds the link sends the newer version after it", async () => {
  const release = Promise.withResolvers<undefined>();
  let current = "first";
  let busy = false;
  const stored: string[] = [];
  const server = mount(WRITE_GRANT, async () => {
    if (busy) {
      return { outcome: "superseded", link: linkedFile };
    }
    const version = current;
    busy = true;
    await release.promise;
    stored.push(version);
    busy = false;
    return {
      outcome: "pushed",
      link: { ...linkedFile, syncedVersionId: version },
    };
  });
  const button = screen.getByRole("button", { name: PUBLISH });
  try {
    fireEvent.click(button);
    await waitFor(() => expect(server.pushes).toHaveLength(1));
    current = "second";
    fireEvent.click(button);
    await waitFor(() =>
      expect(
        server.pushes.length === 2 || server.queryClient.isMutating() === 2,
      ).toBe(true),
    );
  } finally {
    release.resolve(undefined);
  }
  await waitFor(() => expect(server.queryClient.isMutating()).toBe(0));
  expect(stored).toEqual(["first", "second"]);
  expect(server.pushes).toHaveLength(2);
});

test("a version sent again after a lost answer asks for the first run", async () => {
  const toasts = spyOn(stellaToast, "add").mockImplementation(() => "toast");
  let version = FIRST_VERSION;
  let lost = true;
  try {
    const server = mount(
      WRITE_GRANT,
      async () => {
        if (lost) {
          lost = false;
          throw new TypeError("Failed to fetch");
        }
        return { outcome: "pushed", link: linkedFile };
      },
      () => version,
    );
    const press = async (sent: number) => {
      fireEvent.click(screen.getByRole("button", { name: PUBLISH }));
      await waitFor(() => expect(server.keys).toHaveLength(sent));
      await waitFor(() => expect(server.queryClient.isMutating()).toBe(0));
    };
    await press(1);
    await press(2);
    // The next version is another write.
    version = SECOND_VERSION;
    await press(3);

    const [first, again, next] = server.keys;
    expect(first).toEqual(expect.any(String));
    expect(again).toBe(first);
    expect(next).toEqual(expect.any(String));
    expect(next).not.toBe(first);
    expect(server.bodies).toEqual([
      { versionId: FIRST_VERSION },
      { versionId: FIRST_VERSION },
      { versionId: SECOND_VERSION },
    ]);
  } finally {
    toasts.mockRestore();
  }
});

test("pressing twice before the first answer asks for one run", async () => {
  const release = Promise.withResolvers<undefined>();
  const server = mount(WRITE_GRANT, async () => {
    await release.promise;
    return { outcome: "pushed", link: linkedFile };
  });
  const button = screen.getByRole("button", { name: PUBLISH });
  try {
    fireEvent.click(button);
    await waitFor(() => expect(server.keys).toHaveLength(1));
    fireEvent.click(button);
    await waitFor(() => expect(server.queryClient.isMutating()).toBe(2));
  } finally {
    release.resolve(undefined);
  }
  await waitFor(() => expect(server.queryClient.isMutating()).toBe(0));
  expect(server.keys).toEqual([
    expect.any(String),
    server.keys.at(0) ?? "no key",
  ]);
});

test("a queued publish does not send as a replacement member", async () => {
  const release = Promise.withResolvers<undefined>();
  const server = mount(WRITE_GRANT, async () => {
    await release.promise;
    return { outcome: "pushed", link: linkedFile };
  });
  const button = screen.getByRole("button", { name: PUBLISH });
  try {
    fireEvent.click(button);
    await waitFor(() => expect(server.pushes).toHaveLength(1));
    fireEvent.click(button);
    await waitFor(() => expect(server.queryClient.isMutating()).toBe(2));
    server.queryClient.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
  } finally {
    release.resolve(undefined);
  }
  await waitFor(() => expect(server.queryClient.isMutating()).toBe(0));
  expect(server.pushes).toHaveLength(1);
});

test("a superseded automatic publish reports that the version was not saved", async () => {
  const toasts = spyOn(stellaToast, "add").mockImplementation(() => "toast");
  try {
    const server = mount(WRITE_GRANT, async () => ({
      outcome: "superseded",
      link: linkedFile,
    }));
    await publish(server);
    expect(toasts.mock.calls.map(([toast]) => toast)).toEqual([
      { type: "warning", title: messages.sharepoint.conflict.notSavedTitle },
    ]);
    expect(server.pushes).toHaveLength(1);
  } finally {
    toasts.mockRestore();
  }
});

test("a version overtaken by the next one in line is left to that one's answer", async () => {
  const toasts = spyOn(stellaToast, "add").mockImplementation(() => "toast");
  const release = Promise.withResolvers<undefined>();
  let version = FIRST_VERSION;
  let answered = 0;
  try {
    const server = mount(
      WRITE_GRANT,
      async () => {
        answered += 1;
        if (answered > 1) {
          return { outcome: "pushed", link: linkedFile };
        }
        await release.promise;
        return { outcome: "superseded", link: linkedFile };
      },
      () => version,
    );
    const button = screen.getByRole("button", { name: PUBLISH });
    fireEvent.click(button);
    await waitFor(() => expect(server.bodies).toHaveLength(1));
    version = SECOND_VERSION;
    fireEvent.click(button);
    await waitFor(() => expect(server.queryClient.isMutating()).toBe(2));
    release.resolve(undefined);
    await waitFor(() => expect(server.queryClient.isMutating()).toBe(0));

    expect(server.bodies).toEqual([
      { versionId: FIRST_VERSION },
      { versionId: SECOND_VERSION },
    ]);
    expect(toasts).not.toHaveBeenCalled();
  } finally {
    release.resolve(undefined);
    toasts.mockRestore();
  }
});

test("a publish whose write ended without an answer is reported as not confirmed", async () => {
  const toasts = spyOn(stellaToast, "add").mockImplementation(() => "toast");
  try {
    const server = mount(WRITE_GRANT, async () => "unknown");
    await publish(server);
    expect(toasts.mock.calls.map(([toast]) => toast)).toEqual([
      {
        type: "warning",
        title: messages.sharepoint.save.title,
        description: messages.sharepoint.import.unconfirmed,
      },
    ]);
    expect(server.pushes).toHaveLength(1);
  } finally {
    toasts.mockRestore();
  }
});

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
