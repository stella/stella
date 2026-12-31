import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import * as v from "valibot";

import type { OrganizationRoleName } from "@stll/auth-model";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { ChatAttachmentPart } from "@/components/chat/chat-ui-tools-types";
import type { GeneratedFilesChat } from "@/components/chat/generated-file-save";

import { createWebTestEnvironment } from "../../../tests/environment.test-fixtures";
import { pressWhenEnabled } from "../../__fixtures__/disabled-control";

// A DOM for this file only; everything that touches it loads afterwards.
GlobalRegistrator.register({ url: "http://localhost:3000/chat" });

const testEnvironment = createWebTestEnvironment({ file: import.meta.path });
testEnvironment.setEnvIfAbsent("VITE_API_URL", "http://localhost:3001");

const originalFetch = globalThis.fetch;

const { onlineManager, QueryClientProvider } =
  await import("@tanstack/react-query");
const { createAppQueryClient } = await import("@/lib/react-query");
const { createMemoryHistory, createRootRoute, createRouter, RouterProvider } =
  await import("@tanstack/react-router");
const { cleanup, fireEvent, render, waitFor, within } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { ToastProvider } = await import("@stll/ui/toast");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { default: messages } = await import("@/i18n/langs/en.json");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { roleOptions } = await import("@/lib/auth-queries");
const { toSafeId } = await import("@/lib/safe-id");
const { GeneratedFilesCard } =
  await import("@/components/chat/generated-files-card");

const ORGANIZATION_ID = "org-fixture";
const THREAD_ID = toSafeId<"chatThread">(
  "019a0000-0000-7000-8000-000000000001",
);
const MATTER_ID = "019a0000-0000-7000-8000-000000000002";
const FILE_ID = "019a0000-0000-7000-8000-000000000003";
const ENTITY_ID = "019a0000-0000-7000-8000-000000000004";
const MATTER_NAME = "Harbour lease";
const OTHER_MATTER_ID = "019a0000-0000-7000-8000-000000000005";
const OTHER_MATTER_NAME = "Quay repairs";
const FOLDER_ID = "019a0000-0000-7000-8000-000000000006";
/** The buttons of the card's one file, each named after it. */
const SAVE = "Save: lease.pdf";
const SELECT_A_MATTER = "Select a matter: lease.pdf";
const OPEN_DOCUMENT = "Open document: lease.pdf";

const MATTER_CHAT: GeneratedFilesChat = {
  activeOrganizationId: ORGANIZATION_ID,
  threadRef: {
    scope: "workspace",
    threadId: THREAD_ID,
    workspaceId: MATTER_ID,
  },
};
const CHAT_WITHOUT_MATTER: GeneratedFilesChat = {
  activeOrganizationId: ORGANIZATION_ID,
  threadRef: { scope: "global", threadId: THREAD_ID },
};

const LEASE: ChatAttachmentPart = {
  type: "document",
  source: {
    type: "url",
    value: `stella://file::${FILE_ID}`,
    mimeType: "application/pdf",
  },
  metadata: { filename: "lease.pdf", sizeBytes: 2048 },
};

const saveBodySchema = v.object({
  workspaceId: v.string(),
  parentId: v.nullable(v.string()),
});

const matterName = (workspaceId: string) =>
  workspaceId === MATTER_ID ? MATTER_NAME : OTHER_MATTER_NAME;

const savedIn = (workspaceId: string) => ({
  fileId: FILE_ID,
  entityId: ENTITY_ID,
  workspaceId,
  workspaceName: matterName(workspaceId),
});

/** The server's side of the card: what is stored outlives a remount. */
const createServer = () => {
  const state = {
    listStatus: 200,
    listReads: 0,
    saveBodies: [] as unknown[],
    saveRefusal: null as string | null,
    /** The matters the file was saved to, the last save first. */
    savedTo: [] as string[],
    folderNames: [] as unknown[],
    releaseFolder: null as (() => void) | null,
    release: null as (() => void) | null,
  };
  const respond = async (request: Request): Promise<Response> => {
    const { pathname } = new URL(request.url);
    if (pathname.endsWith("/file-documents")) {
      state.listReads += 1;
      return state.listStatus === 200
        ? Response.json({
            type: "complete",
            documents: state.savedTo.map(savedIn),
          })
        : Response.json({ message: "Unavailable" }, { status: 500 });
    }
    if (request.method === "POST" && pathname.endsWith("/document")) {
      expect(pathname).toBe(
        `/v1/chat/threads/${THREAD_ID}/files/${FILE_ID}/document`,
      );
      const body = v.parse(saveBodySchema, await request.json());
      state.saveBodies.push(body);
      if (state.saveRefusal !== null) {
        return Response.json(
          { code: "file_security_rejected", message: state.saveRefusal },
          { status: 422 },
        );
      }
      await new Promise<void>((resolve) => {
        state.release = resolve;
      });
      state.savedTo = [
        body.workspaceId,
        ...state.savedTo.filter((id) => id !== body.workspaceId),
      ];
      return Response.json(savedIn(body.workspaceId));
    }
    if (pathname.endsWith("/folders")) {
      return Response.json({ items: [], nextCursor: null });
    }
    if (request.method === "PUT" && pathname.startsWith("/v1/entities/")) {
      if (!onlineManager.isOnline()) {
        throw new TypeError("Failed to fetch");
      }
      state.folderNames.push(await request.json());
      await new Promise<void>((resolve) => {
        state.releaseFolder = resolve;
      });
      return Response.json({ entityId: FOLDER_ID });
    }
    if (request.method === "GET" && pathname === "/v1/workspaces") {
      return Response.json({
        workspaces: [MATTER_ID, OTHER_MATTER_ID].map((id) => ({
          id,
          name: matterName(id),
          client: null,
          color: null,
        })),
      });
    }
    return Response.json([]);
  };
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) =>
      await respond(new Request(input, init)),
    { preconnect: originalFetch.preconnect },
  );
  return state;
};

type MountOptions = {
  chat: GeneratedFilesChat;
  role?: OrganizationRoleName;
};

const mountCard = async ({ chat, role = "owner" }: MountOptions) => {
  const client = createAppQueryClient();
  client.setDefaultOptions({
    ...client.getDefaultOptions(),
    queries: { retry: false },
  });
  client.setQueryData(roleOptions.queryKey, role);
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => (
        <GeneratedFilesCard chat={chat} messageId="message" parts={[LEASE]} />
      ),
    }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  return render(
    <IntlProvider locale="en" messages={messages}>
      <FormattingProvider locale="en" timeZone="UTC">
        <QueryClientProvider client={client}>
          <AuthenticatedUserProvider
            user={{
              activeOrganizationId: ORGANIZATION_ID,
              id: "user-fixture",
              email: "member@example.test",
              image: null,
              name: "Fixture member",
              preferredName: null,
              timezoneId: "UTC",
              wordEditShortcut: null,
            }}
          >
            <TooltipProvider>
              <ToastProvider closeLabel="Close notification">
                <RouterProvider router={router} />
              </ToastProvider>
            </TooltipProvider>
          </AuthenticatedUserProvider>
        </QueryClientProvider>
      </FormattingProvider>
    </IntlProvider>,
  );
};

afterEach(() => {
  onlineManager.setOnline(true);
  cleanup();
  globalThis.fetch = originalFetch;
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

describe("saving a chat's file from its card", () => {
  test("one click saves into the chat's matter, a second one meanwhile does nothing, and a reload shows where it went", async () => {
    const server = createServer();
    const view = await mountCard({ chat: MATTER_CHAT });

    const button = await view.findByRole("button", { name: SAVE });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => {
      expect(server.release).not.toBeNull();
    });
    server.release?.();

    await view.findByRole("button", { name: OPEN_DOCUMENT });
    expect(view.getByText(new RegExp(` · ${MATTER_NAME}$`, "u"))).toBeTruthy();
    expect(server.saveBodies).toEqual([
      { workspaceId: MATTER_ID, parentId: null },
    ]);
    // The answer does not say whether the document is new, so nor does this.
    await view.findByText(messages.common.saved);
    expect(
      view.queryByText(messages.workspaces.copyToMatter.copied),
    ).toBeNull();

    view.unmount();
    const reloaded = await mountCard({ chat: MATTER_CHAT });
    await reloaded.findByRole("button", { name: OPEN_DOCUMENT });
    expect(reloaded.queryByRole("button", { name: SAVE })).toBeNull();
  });

  test("a chat without a matter asks which one", async () => {
    const server = createServer();
    const view = await mountCard({ chat: CHAT_WITHOUT_MATTER });

    const opener = await view.findByRole("button", { name: SELECT_A_MATTER });
    opener.focus();
    fireEvent.click(opener);
    const dialog = await view.findByRole("dialog");
    expect(server.saveBodies).toEqual([]);
    fireEvent.click(await view.findByText(MATTER_NAME));
    await pressWhenEnabled(() =>
      within(dialog).getByRole("button", { name: messages.common.save }),
    );
    await waitFor(() => {
      expect(server.release).not.toBeNull();
    });
    server.release?.();

    await view.findByRole("button", { name: OPEN_DOCUMENT });
    await waitFor(() => {
      expect(dialog.isConnected).toBe(false);
    });
    // The button that opened the picker is gone; focus is on what replaced it.
    await waitFor(() => {
      expect(
        globalThis.document.activeElement?.getAttribute("aria-label"),
      ).toBe(OPEN_DOCUMENT);
    });
    expect(server.saveBodies).toEqual([
      { workspaceId: MATTER_ID, parentId: null },
    ]);
  });

  test("a save to another matter names that matter, also after a reload", async () => {
    const server = createServer();
    server.savedTo = [MATTER_ID];
    const view = await mountCard({ chat: MATTER_CHAT });
    await view.findByText(new RegExp(` · ${MATTER_NAME}$`, "u"));

    fireEvent.click(view.getByRole("button", { name: SELECT_A_MATTER }));
    fireEvent.click(
      await view.findByRole("menuitem", {
        name: messages.common.selectAMatter,
      }),
    );
    const dialog = within(await view.findByRole("dialog"));
    fireEvent.click(await dialog.findByText(OTHER_MATTER_NAME));
    fireEvent.click(dialog.getByRole("button", { name: messages.common.save }));
    await waitFor(() => {
      expect(server.release).not.toBeNull();
    });
    server.release?.();

    const named = new RegExp(` · ${OTHER_MATTER_NAME}$`, "u");
    await view.findByText(named);
    view.unmount();
    const reloaded = await mountCard({ chat: MATTER_CHAT });
    await reloaded.findByText(named);
  });

  test("a save shows its document also when the list cannot be read", async () => {
    const server = createServer();
    server.listStatus = 500;
    const view = await mountCard({ chat: MATTER_CHAT });
    await waitFor(() => {
      expect(server.listReads).toBeGreaterThan(0);
    });

    fireEvent.click(view.getByRole("button", { name: SAVE }));
    await waitFor(() => {
      expect(server.release).not.toBeNull();
    });
    const readsBefore = server.listReads;
    server.release?.();

    await view.findByText(messages.common.saved);
    // The read after the save failed too.
    expect(server.listReads).toBeGreaterThan(readsBefore);
    expect(view.getByRole("button", { name: OPEN_DOCUMENT })).toBeTruthy();
    expect(view.getByText(new RegExp(` · ${MATTER_NAME}$`, "u"))).toBeTruthy();
  });

  /** Opens the picker for the card's file and names a new folder in it. */
  const pickNewFolder = async () => {
    const view = await mountCard({ chat: CHAT_WITHOUT_MATTER });
    fireEvent.click(await view.findByRole("button", { name: SELECT_A_MATTER }));
    const popup = await view.findByRole("dialog");
    const dialog = within(popup);
    fireEvent.click(await dialog.findByText(MATTER_NAME));
    fireEvent.click(await dialog.findByText(messages.workspaces.newFolder));
    const name = dialog.getByRole("textbox", {
      name: messages.workspaces.newFolder,
    });
    fireEvent.change(name, { target: { value: "Drafts" } });
    fireEvent.keyDown(name, { key: "Enter" });
    return { dialog, popup, view };
  };

  test("the picker stays open while it makes a folder and saves", async () => {
    const server = createServer();
    const { dialog, popup, view } = await pickNewFolder();
    fireEvent.click(dialog.getByRole("button", { name: messages.common.save }));

    const tryToLeave = () => {
      for (const button of dialog.getAllByRole("button")) {
        if (
          button.textContent === messages.common.cancel ||
          button.getAttribute("aria-label") === messages.common.close
        ) {
          fireEvent.click(button);
        }
      }
      // The second Escape is the one that discards unsaved picks.
      fireEvent.keyDown(popup, { key: "Escape" });
      fireEvent.keyDown(popup, { key: "Escape" });
      expect(view.getByRole("dialog")).toBe(popup);
    };
    await waitFor(() => {
      expect(server.releaseFolder).not.toBeNull();
    });
    tryToLeave();
    server.releaseFolder?.();
    await waitFor(() => {
      expect(server.release).not.toBeNull();
    });
    tryToLeave();
    server.release?.();

    await waitFor(() => {
      expect(popup.isConnected).toBe(false);
    });
    expect(server.folderNames).toHaveLength(1);
    expect(server.saveBodies).toEqual([
      { workspaceId: MATTER_ID, parentId: FOLDER_ID },
    ]);
  });

  test("a new folder without a connection fails at once, and the picker can be left", async () => {
    const server = createServer();
    const { dialog, popup, view } = await pickNewFolder();
    onlineManager.setOnline(false);
    fireEvent.click(dialog.getByRole("button", { name: messages.common.save }));

    await pressWhenEnabled(() =>
      dialog.getByRole("button", { name: messages.common.cancel }),
    );
    await waitFor(() => {
      expect(popup.isConnected).toBe(false);
    });
    onlineManager.setOnline(true);
    // Nothing was left waiting for the connection.
    await view.findByRole("button", { name: SELECT_A_MATTER });
    expect(server.folderNames).toEqual([]);
    expect(server.saveBodies).toEqual([]);
  });

  test("a refused file says so and stays on offer", async () => {
    const server = createServer();
    server.saveRefusal = "File rejected: the content is not a PDF";
    const view = await mountCard({ chat: MATTER_CHAT });

    fireEvent.click(await view.findByRole("button", { name: SAVE }));

    await view.findByText(messages.errors.apiCodes.fileSecurityRejected);
    expect(view.getByRole("button", { name: SAVE })).toBeTruthy();
    expect(view.queryByRole("button", { name: OPEN_DOCUMENT })).toBeNull();
  });

  test("a failed read of where files went leaves the save on offer", async () => {
    const server = createServer();
    server.listStatus = 500;
    const view = await mountCard({ chat: MATTER_CHAT });

    await waitFor(() => {
      expect(server.listReads).toBeGreaterThan(0);
    });
    expect(view.getByRole("button", { name: SAVE })).toBeTruthy();
  });

  test("a member who may not add documents is offered no save", async () => {
    const server = createServer();
    const view = await mountCard({ chat: MATTER_CHAT, role: "external" });

    await waitFor(() => {
      expect(server.listReads).toBeGreaterThan(0);
    });
    expect(view.queryByRole("button", { name: SAVE })).toBeNull();
    expect(view.queryByRole("button", { name: SELECT_A_MATTER })).toBeNull();
  });
});
