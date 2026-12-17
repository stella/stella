import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import {
  SHAREPOINT_ITEM_KIND,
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
const { create } = await import("zustand");
const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { roleOptions } = await import("@/lib/auth-queries");
const { sharepointAccessOptions } = await import("./sharepoint-queries");
const { SharepointFirstUseImportAction, SharepointFirstUseImportDialog } =
  await import("./sharepoint-first-use-import");

afterEach(async () => {
  await act(async () => cleanup());
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const WORKSPACE_ID = "matter-fixture";
const DRIVE = { id: "b!onedrive", name: "OneDrive", driveType: "business" };
const CLAIM = {
  id: "01CLAIM",
  driveId: DRIVE.id,
  name: "Statement of claim.pdf",
  kind: SHAREPOINT_ITEM_KIND.file,
  size: 2048,
  mimeType: "application/pdf",
  lastModifiedAt: "2026-10-01T09:00:00Z",
  webUrl: null,
  eTag: null,
};
const REPLY = { ...CLAIM, id: "01REPLY", name: "Reply.pdf" };
const READER = {
  userId: "colleague",
  name: "Ada Colleague",
  email: "ada@example.test",
  image: null,
};
const picker = messages.sharepoint.picker;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

type MountOptions = {
  /** `absent` is a deployment without SharePoint, which answers 404. */
  sharepoint?: "enabled" | "absent";
  accessPolicy?: SharepointAccessPolicy;
};

/**
 * The matter's layout holds the dialog; its first-use screen, which offers
 * the action, shows only while the matter has no documents.
 */
const mount = ({
  sharepoint = "enabled",
  accessPolicy = SHAREPOINT_ACCESS_POLICY.off,
}: MountOptions = {}) => {
  const imports: unknown[] = [];
  const importAnswer = Promise.withResolvers<undefined>();
  const useMatterDocuments = create(() => ({ empty: true }));
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      if (pathname.endsWith("/sharepoint/connection")) {
        if (sharepoint === "absent") {
          return Response.json({ message: "Not found" }, { status: 404 });
        }
        return Response.json({
          connection: {
            id: "connection",
            status: "connected",
            scope: "Files.Read.All",
            accountLabel: "lawyer@example.test",
            expiresAt: null,
            lastUsedAt: null,
            createdAt: "2026-10-01T09:00:00Z",
          },
          enabledCapabilities: ["files.read"],
          sync: SHAREPOINT_SYNC_AVAILABILITY.unavailable,
          accessPolicy,
        });
      }
      if (pathname.endsWith(`/sharepoint/readers/${WORKSPACE_ID}`)) {
        return Response.json({
          policy: accessPolicy,
          visibility: "all_members",
          readers: [READER],
        });
      }
      if (pathname.endsWith("/sharepoint/sites")) {
        return Response.json({ items: [], nextCursor: null });
      }
      if (pathname.endsWith("/sharepoint/drives")) {
        return Response.json({ items: [DRIVE], nextCursor: null, limit: 100 });
      }
      if (pathname.endsWith("/children")) {
        return Response.json({
          items: [CLAIM, REPLY],
          nextCursor: null,
          limit: 100,
        });
      }
      if (
        request.method === "POST" &&
        pathname.includes("/sharepoint/imports/")
      ) {
        const body = await request.json();
        imports.push(body);
        if (
          accessPolicy === SHAREPOINT_ACCESS_POLICY.warn &&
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
        await importAnswer.promise;
        // One file lands and one fails: the dialog stays to list both, where
        // a clean import would close it and say so in a toast.
        return Response.json({
          results: [
            {
              driveId: DRIVE.id,
              itemId: CLAIM.id,
              status: "created",
              entityId: "entity-1",
              name: CLAIM.name,
              versionNumber: 1,
            },
            {
              driveId: DRIVE.id,
              itemId: REPLY.id,
              status: "failed",
              code: SHAREPOINT_REFUSAL_CODE.fileTooLarge,
              message: "The file is larger than a document may be",
            },
          ],
        });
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
  queryClient.setQueryData(roleOptions.queryKey, "member");
  const Matter = () => {
    const empty = useMatterDocuments((state) => state.empty);
    return (
      <>
        <SharepointFirstUseImportDialog workspaceId={WORKSPACE_ID} />
        {empty && <SharepointFirstUseImportAction workspaceId={WORKSPACE_ID} />}
      </>
    );
  };
  render(
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <TooltipProvider>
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
              <Matter />
            </AuthenticatedUserProvider>
          </TooltipProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  return {
    queryClient,
    imports,
    answerImport: () => importAnswer.resolve(undefined),
    /** The matter's first document arrives and the empty screen goes. */
    firstFileArrives: async () => {
      await act(async () => useMatterDocuments.setState({ empty: false }));
    },
  };
};

const pickFiles = async () => {
  fireEvent.click(await screen.findByRole("button", { name: picker.menuItem }));
  fireEvent.click(
    await screen.findByRole("button", { name: picker.myOneDrive }),
  );
  fireEvent.click(await screen.findByRole("button", { name: DRIVE.name }));
  fireEvent.click(await screen.findByRole("checkbox", { name: CLAIM.name }));
  fireEvent.click(screen.getByRole("checkbox", { name: REPLY.name }));
  fireEvent.click(screen.getByRole("button", { name: messages.common.import }));
};

test("the import's outcome stays on screen after its first file ends the empty screen", async () => {
  const server = mount();

  await pickFiles();
  await waitFor(() => expect(server.imports).toHaveLength(1));
  await server.firstFileArrives();
  expect(screen.queryByRole("button", { name: picker.menuItem })).toBeNull();
  server.answerImport();

  expect(
    await screen.findByText(messages.errors.apiCodes.sharepointFileTooLarge),
  ).toBeDefined();
  expect(screen.getByText(messages.sharepoint.import.created)).toBeDefined();
});

test("the readers confirmation stays when the empty screen goes before it is answered", async () => {
  const server = mount({ accessPolicy: SHAREPOINT_ACCESS_POLICY.warn });

  await pickFiles();
  await screen.findByRole("region", {
    name: messages.sharepoint.accessWarning.title,
  });
  await server.firstFileArrives();

  expect(await screen.findByText(READER.name)).toBeDefined();
  fireEvent.click(screen.getByRole("button", { name: messages.common.import }));
  await waitFor(() => expect(server.imports).toHaveLength(2));
  server.answerImport();
  expect(
    await screen.findByText(messages.errors.apiCodes.sharepointFileTooLarge),
  ).toBeDefined();
  expect(screen.getByText(messages.sharepoint.import.created)).toBeDefined();
});

test("a deployment without SharePoint offers only the upload", async () => {
  const { queryClient } = mount({ sharepoint: "absent" });

  // The gate is read, then nothing is offered.
  const gate = sharepointAccessOptions({
    organizationId: "organization-fixture",
    userId: "user",
  }).queryKey;
  await waitFor(() =>
    expect(queryClient.getQueryState(gate)?.status).toBe("success"),
  );
  await act(async () => {
    await Promise.resolve();
  });
  expect(screen.queryByRole("button", { name: picker.menuItem })).toBeNull();
});
