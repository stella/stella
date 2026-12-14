import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import {
  SHAREPOINT_FILE_LINK_MODE,
  SHAREPOINT_FILE_LINK_STATUS,
  SHAREPOINT_LINK_KEEPER,
  SHAREPOINT_LINK_SYNC_RESULT,
  SHAREPOINT_REFUSAL_CODE,
  SHAREPOINT_SYNC_AVAILABILITY,
} from "@stll/api-contract/sharepoint";
import {
  SHAREPOINT_ACCESS_POLICY,
  SHAREPOINT_ACCESS_WARNING_UNCONFIRMED_CODE,
  type SharepointAccessPolicy,
} from "@stll/api-contract/sharepoint-access";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json" with { type: "json" };

GlobalRegistrator.register({
  url: "http://localhost:3000/workspaces/matter-fixture",
});
const originalFetch = globalThis.fetch;
const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { roleOptions } = await import("@/lib/auth-queries");
const { SharepointLinkStatus } = await import("./sharepoint-link-status");

afterEach(async () => {
  await act(async () => cleanup());
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const WORKSPACE_ID = "matter-fixture";
const ENTITY_ID = "019a0000-0000-7000-8000-000000000003";
const VIEWER = "user";
const MEMBER = "member";
const WEB_URL = "https://contoso.sharepoint.com/Engagement%20letter.docx";
const FILE_NAME = "Engagement letter.docx";

const linkOf = (syncUserId: string) => ({
  entityId: ENTITY_ID,
  driveId: "b!engagementLetters",
  itemId: "01LETTER",
  webUrl: WEB_URL,
  mode: SHAREPOINT_FILE_LINK_MODE.synced,
  syncUserId,
  status: SHAREPOINT_FILE_LINK_STATUS.inSync,
  seenAt: "2026-12-01T09:00:00Z",
  observedAt: "2026-12-07T09:00:00Z",
  failureCode: null,
});

type Stored =
  | ReturnType<typeof linkOf>
  | (Omit<ReturnType<typeof linkOf>, "mode" | "syncUserId"> & {
      mode: typeof SHAREPOINT_FILE_LINK_MODE.snapshot;
      syncUserId: null;
    })
  | "not-linked";

/** A document imported once, which nothing keeps up to date. */
const snapshotLink = () => ({
  ...linkOf(VIEWER),
  mode: SHAREPOINT_FILE_LINK_MODE.snapshot,
  syncUserId: null,
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const mount = (
  stored: Stored,
  {
    currentFileName = FILE_NAME,
    accessPolicy = SHAREPOINT_ACCESS_POLICY.off,
  }: {
    currentFileName?: string | null;
    accessPolicy?: SharepointAccessPolicy;
  } = {},
) => {
  const writes: { method: string; path: string; body: unknown }[] = [];
  let current = stored;
  let linkReads = 0;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      if (pathname.endsWith("/sharepoint/connection")) {
        return Response.json({
          connection: {
            id: "connection",
            status: "connected",
            scope: "Files.ReadWrite.All",
            capabilities: ["files.read", "files.readwrite"],
            accountLabel: "lawyer@example.test",
            expiresAt: null,
            lastUsedAt: null,
            createdAt: "2026-10-01T09:00:00Z",
          },
          enabledCapabilities: ["files.read", "files.readwrite"],
          sync: SHAREPOINT_SYNC_AVAILABILITY.available,
          accessPolicy,
        });
      }
      if (pathname.endsWith(`/sharepoint/readers/${WORKSPACE_ID}`)) {
        return Response.json({
          policy: accessPolicy,
          visibility: "admins_and_assigned",
          readers: [
            {
              userId: MEMBER,
              name: "Ada Okafor",
              email: "ada@example.test",
              image: null,
            },
          ],
        });
      }
      if (pathname.endsWith(`/workspaces/${WORKSPACE_ID}/members`)) {
        return Response.json([
          {
            userId: MEMBER,
            user: {
              name: "Ada Okafor",
              email: "ada@example.test",
              image: null,
            },
          },
        ]);
      }
      if (pathname.includes(`/sharepoint/links/${WORKSPACE_ID}/${ENTITY_ID}`)) {
        if (request.method === "GET") {
          linkReads += 1;
          return current === "not-linked"
            ? Response.json(
                {
                  code: SHAREPOINT_REFUSAL_CODE.notLinked,
                  message: "This document is not linked to a SharePoint file",
                },
                { status: 404 },
              )
            : Response.json({ link: current });
        }
        const body = request.method === "PATCH" ? await request.json() : null;
        writes.push({ method: request.method, path: pathname, body });
        if (
          accessPolicy === SHAREPOINT_ACCESS_POLICY.warn &&
          current !== "not-linked" &&
          current.mode === SHAREPOINT_FILE_LINK_MODE.snapshot &&
          !(isRecord(body) && body["confirmAccessWarning"] === true)
        ) {
          return Response.json(
            {
              code: SHAREPOINT_ACCESS_WARNING_UNCONFIRMED_CODE,
              message: "Confirm who will be able to read these files",
            },
            { status: 409 },
          );
        }
        // Every write here leaves the link kept by the viewer.
        current = linkOf(VIEWER);
        return pathname.endsWith("/sync")
          ? Response.json({
              result: SHAREPOINT_LINK_SYNC_RESULT.inSync,
              versionNumber: null,
              link: current,
            })
          : Response.json({ link: current });
      }
      return Response.json(
        { message: `Unexpected request: ${pathname}` },
        { status: 500 },
      );
    },
  );
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  queryClient.setQueryData(roleOptions.queryKey, "member");
  const view = render(
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <AuthenticatedUserProvider
            user={{
              activeOrganizationId: "organization-fixture",
              email: "lawyer@example.test",
              id: VIEWER,
              image: null,
              name: "Lawyer",
              preferredName: null,
              timezoneId: "Europe/Prague",
              wordEditShortcut: null,
            }}
          >
            <SharepointLinkStatus
              currentFileName={currentFileName}
              entityId={ENTITY_ID}
              workspaceId={WORKSPACE_ID}
            />
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  return { view, writes, linkReads: () => linkReads };
};

const link = messages.sharepoint.link;

test("a document the viewer keeps up to date says so and checks for changes on request", async () => {
  const server = mount(linkOf(VIEWER));

  expect(await screen.findByText(link.keeping.viewer)).toBeDefined();
  expect(screen.getByText(link.status.inSync)).toBeDefined();
  expect(
    screen.getByRole("link", { name: link.open }).getAttribute("href"),
  ).toBe(WEB_URL);
  // The viewer already keeps it: nothing asks them to agree again.
  expect(screen.queryByText(messages.sharepoint.sync.consent)).toBeNull();

  fireEvent.click(await screen.findByRole("button", { name: link.checkNow }));

  await waitFor(() => expect(server.writes).toHaveLength(1));
  expect(server.writes.at(0)).toMatchObject({
    method: "POST",
    path: expect.stringMatching(/\/sync$/u),
  });
});

test("another member's link names them and can be taken over, beside what that lets stella read", async () => {
  const server = mount(linkOf(MEMBER));

  expect(
    await screen.findByText("Ada Okafor keeps this document up to date."),
  ).toBeDefined();
  expect(screen.getByText(messages.sharepoint.sync.consent)).toBeDefined();

  fireEvent.click(await screen.findByRole("button", { name: link.takeOver }));

  await waitFor(() => expect(server.writes).toHaveLength(1));
  expect(server.writes.at(0)).toMatchObject({
    method: "PATCH",
    body: {
      mode: SHAREPOINT_FILE_LINK_MODE.synced,
      keptBy: SHAREPOINT_LINK_KEEPER.caller,
    },
  });
  expect(await screen.findByText(link.keeping.viewer)).toBeDefined();
});

test("a published document without a link offers to save it to SharePoint", async () => {
  mount("not-linked");

  fireEvent.click(
    await screen.findByRole("button", { name: messages.sharepoint.save.title }),
  );

  expect(
    await screen.findByRole("dialog", { name: messages.sharepoint.save.title }),
  ).toBeDefined();
});

test("a document without a link or a published version shows nothing", async () => {
  const server = mount("not-linked", { currentFileName: null });

  await waitFor(() => expect(server.linkReads()).toBe(1));
  expect(server.view.container.textContent).toBe("");
});

test("keeping a document up to date asks who will read it when the organization does", async () => {
  const server = mount(snapshotLink(), {
    accessPolicy: SHAREPOINT_ACCESS_POLICY.warn,
  });

  fireEvent.click(
    await screen.findByRole("button", {
      name: messages.sharepoint.sync.keepUpToDate,
    }),
  );

  const warning = await screen.findByRole("alertdialog", {
    name: messages.sharepoint.accessWarning.title,
  });
  expect(await within(warning).findByText("Ada Okafor")).toBeDefined();
  // The refusal is the question, not a failure.
  expect(screen.queryByText(messages.errors.actionFailed)).toBeNull();

  fireEvent.click(
    within(warning).getByRole("button", {
      name: messages.sharepoint.sync.keepUpToDate,
    }),
  );

  await waitFor(() => expect(server.writes).toHaveLength(2));
  expect(server.writes.at(1)).toMatchObject({
    method: "PATCH",
    body: {
      mode: SHAREPOINT_FILE_LINK_MODE.synced,
      confirmAccessWarning: true,
    },
  });
  expect(await screen.findByText(link.keeping.viewer)).toBeDefined();
});
