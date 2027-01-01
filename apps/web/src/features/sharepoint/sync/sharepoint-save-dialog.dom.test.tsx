import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import {
  SHAREPOINT_FILE_LINK_MODE,
  SHAREPOINT_FILE_LINK_STATUS,
  SHAREPOINT_ITEM_KIND,
  SHAREPOINT_LINK_DESTINATION,
  SHAREPOINT_LINK_LAST_CHECK,
  SHAREPOINT_REFUSAL_CODE,
  SHAREPOINT_SYNC_AVAILABILITY,
} from "@stll/api-contract/sharepoint";
import {
  SHAREPOINT_ACCESS_POLICY,
  SHAREPOINT_ACCESS_WARNING_UNCONFIRMED_CODE,
  type SharepointAccessPolicy,
} from "@stll/api-contract/sharepoint-access";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import messages from "@/i18n/langs/en.json" with { type: "json" };

import { sharepointWriteRunServer } from "./sharepoint-write-run.test-support";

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
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { stellaToast } = await import("@stll/ui/toast");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const {
  SharepointSaveDialog,
  SharepointSaveDialogHost,
  useOpenSharepointSaveDialog,
} = await import("./sharepoint-save-dialog");
const { SHAREPOINT_LINK_READ, sharepointLinkOptions } =
  await import("../sharepoint-queries");

// Unmounting inside act lets the tooltip popups opened by the clicks settle.
afterEach(async () => {
  await act(async () => cleanup());
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const WORKSPACE_ID = "matter-fixture";
const ENTITY_ID = "019a0000-0000-7000-8000-000000000003";
const FILE_NAME = "Engagement letter.docx";
const DRIVE = { id: "b!onedrive", name: "OneDrive", driveType: "business" };
const PLEADINGS = {
  id: "01PLEADINGS",
  driveId: DRIVE.id,
  name: "Pleadings",
  kind: SHAREPOINT_ITEM_KIND.folder,
  size: null,
  mimeType: null,
  lastModifiedAt: "2026-10-01T09:00:00Z",
  webUrl: null,
  eTag: null,
};
const TAKEN = {
  ...PLEADINGS,
  id: "01TAKEN",
  name: FILE_NAME,
  kind: SHAREPOINT_ITEM_KIND.file,
  size: 2048,
  mimeType:
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
};

/** The member's own grant; null when they have not connected. */
type Grant = "read" | "readwrite" | null;

const AUTHORIZE_URL = "https://login.microsoftonline.com/organizations/oauth2";

const READER = {
  userId: "colleague",
  name: "Ada Colleague",
  email: "ada@example.test",
  image: null,
};

type WriteRunServer = ReturnType<typeof sharepointWriteRunServer>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const HostedSaveEntry = ({ fileName }: { fileName: string }) => {
  const open = useOpenSharepointSaveDialog();
  return (
    <button
      type="button"
      onClick={() =>
        open({ workspaceId: WORKSPACE_ID, entityId: ENTITY_ID, fileName })
      }
    >
      {messages.sharepoint.save.title}
    </button>
  );
};

const mount = ({
  fileName = FILE_NAME,
  grant = "readwrite",
  writeAllowed = true,
  refusal = null,
  answer = null,
  accessPolicy = SHAREPOINT_ACCESS_POLICY.off,
  hosted = false,
}: {
  fileName?: string;
  grant?: Grant;
  /** Whether the organization lets members save files. */
  writeAllowed?: boolean;
  refusal?: { status: number; code: string } | null;
  /** The save's answer, when it is not the usual one. */
  answer?: ((server: WriteRunServer) => Response | Promise<Response>) | null;
  hosted?: boolean;
  /** Whether the organization asks who will read files from SharePoint. */
  accessPolicy?: SharepointAccessPolicy;
}) => {
  const creates: { pathname: string; body: unknown }[] = [];
  const keys: (string | null)[] = [];
  const connects: unknown[] = [];
  const openChanges: boolean[] = [];
  const writeRuns = sharepointWriteRunServer();
  let runReads = 0;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      const ended = writeRuns.read(pathname);
      if (ended !== null) {
        runReads += 1;
        return ended;
      }
      if (pathname.endsWith("/sharepoint/connection")) {
        return Response.json({
          connection:
            grant === null
              ? null
              : {
                  id: "connection",
                  status: "connected",
                  scope: "Files.ReadWrite.All",
                  capabilities:
                    grant === "readwrite"
                      ? ["files.read", "files.readwrite"]
                      : ["files.read"],
                  accountLabel: "lawyer@example.test",
                  expiresAt: null,
                  lastUsedAt: null,
                  createdAt: "2026-10-01T09:00:00Z",
                },
          enabledCapabilities: writeAllowed
            ? ["files.read", "files.readwrite"]
            : ["files.read"],
          sync: SHAREPOINT_SYNC_AVAILABILITY.available,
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
      if (
        request.method === "POST" &&
        pathname.endsWith("/sharepoint/connect")
      ) {
        connects.push(await request.json());
        return Response.json({ authorizeUrl: AUTHORIZE_URL });
      }
      if (pathname.endsWith("/sharepoint/sites")) {
        return Response.json({ items: [], nextCursor: null });
      }
      if (pathname.endsWith("/sharepoint/drives")) {
        return Response.json({ items: [DRIVE], nextCursor: null, limit: 100 });
      }
      if (
        pathname.includes("/sharepoint/drives/") &&
        pathname.endsWith("/children")
      ) {
        return Response.json({
          items: pathname.includes("/items/root/") ? [PLEADINGS] : [TAKEN],
          nextCursor: null,
          limit: 100,
        });
      }
      if (
        request.method === "POST" &&
        pathname.endsWith(`/sharepoint/links/${WORKSPACE_ID}/${ENTITY_ID}`)
      ) {
        const body: unknown = await request.json();
        creates.push({ pathname, body });
        keys.push(request.headers.get("Idempotency-Key"));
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
        if (answer !== null) {
          return await answer(writeRuns);
        }
        if (refusal !== null) {
          return writeRuns.start({ status: "refused", error: refusal });
        }
        return writeRuns.start({
          status: "completed",
          outcome: "created",
          link: {
            entityId: ENTITY_ID,
            driveId: DRIVE.id,
            itemId: "01NEW",
            webUrl:
              "https://contoso-my.sharepoint.com/Engagement%20letter.docx",
            mode: SHAREPOINT_FILE_LINK_MODE.synced,
            syncUserId: "user",
            status: SHAREPOINT_FILE_LINK_STATUS.inSync,
            seenAt: "2026-12-01T09:00:00Z",
            observedAt: "2026-12-01T09:00:00Z",
            failureCode: null,
            lastCheck: SHAREPOINT_LINK_LAST_CHECK.read,
          },
        });
      }
      return Response.json(
        { message: `Unexpected request: ${request.method} ${pathname}` },
        { status: 500 },
      );
    },
  );
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const tree = (fieldId: string) => (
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
                timezoneId: "Europe/Prague",
                wordEditShortcut: null,
              }}
            >
              {hosted ? (
                <SharepointSaveDialogHost>
                  <HostedSaveEntry key={fieldId} fileName={fileName} />
                </SharepointSaveDialogHost>
              ) : (
                <SharepointSaveDialog
                  entityId={ENTITY_ID}
                  fileName={fileName}
                  onOpenChange={(next) => {
                    openChanges.push(next);
                  }}
                  open
                  workspaceId={WORKSPACE_ID}
                />
              )}
            </AuthenticatedUserProvider>
          </TooltipProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>
  );
  const view = render(tree("opening-field"));
  return {
    creates,
    keys,
    connects,
    openChanges,
    queryClient,
    runReads: () => runReads,
    unmount: view.unmount,
    replaceField: () => view.rerender(tree("published-field")),
  };
};

const save = messages.sharepoint.save;

/** Opens My OneDrive, its drive and the Pleadings folder, then chooses it. */
const choosePleadings = async () => {
  fireEvent.click(
    await screen.findByRole("button", {
      name: messages.sharepoint.picker.myOneDrive,
    }),
  );
  fireEvent.click(await screen.findByRole("button", { name: DRIVE.name }));
  fireEvent.click(await screen.findByRole("button", { name: PLEADINGS.name }));
  // The folder's files are listed, so a taken name shows before saving.
  expect(await screen.findByText(FILE_NAME)).toBeDefined();
  fireEvent.click(screen.getByRole("button", { name: save.chooseFolder }));
};

test("saves the document as a new file in the chosen folder and links it", async () => {
  const server = mount({});
  const linkKey = sharepointLinkOptions({
    workspaceId: WORKSPACE_ID,
    entityId: ENTITY_ID,
  }).queryKey;
  server.queryClient.setQueryData(linkKey, {
    type: SHAREPOINT_LINK_READ.notLinked,
  });

  // Nothing is chosen until a folder is open.
  const choose = await screen.findByRole("button", { name: save.chooseFolder });
  expect(choose.getAttribute("aria-disabled")).toBe("true");

  await choosePleadings();

  expect(
    await screen.findByText(
      (_content, element) =>
        element?.tagName === "P" &&
        element.textContent ===
          `Save the current version as a new file in ${PLEADINGS.name}?`,
    ),
  ).toBeDefined();
  const name = screen.getByRole("textbox", { name: save.fileName });
  expect(name).toHaveProperty("value", "Engagement letter");
  expect(screen.getByText(".docx")).toBeDefined();
  fireEvent.change(name, {
    target: { value: "Engagement letter (signed)" },
  });
  fireEvent.click(screen.getByRole("button", { name: messages.common.save }));

  await waitFor(() => expect(server.openChanges).toEqual([false]));
  expect(server.creates).toEqual([
    {
      pathname: `/v1/sharepoint/links/${WORKSPACE_ID}/${ENTITY_ID}`,
      body: {
        destination: {
          type: SHAREPOINT_LINK_DESTINATION.folder,
          driveId: DRIVE.id,
          parentItemId: PLEADINGS.id,
        },
        fileName: "Engagement letter (signed).docx",
      },
    },
  ]);
  await waitFor(() =>
    expect(server.queryClient.getQueryState(linkKey)?.isInvalidated).toBe(true),
  );
});

// Only a run that says the file was created is a save, and one that says
// nothing is no failure either: the file may exist, so nothing offers to save
// it again.
test.each([
  [
    "a save that ended without an answer",
    (server: WriteRunServer) => server.start({ status: "unknown" }),
  ],
  [
    "a save that names another outcome",
    (server: WriteRunServer) =>
      server.start({ status: "completed", outcome: "in_sync", link: null }),
  ],
  ["an answer without a run", () => Response.json({ link: null })],
])(
  "%s is reported as not confirmed and closes the dialog",
  async (_, answer) => {
    const toasts = spyOn(stellaToast, "add").mockImplementation(() => "toast");
    try {
      const server = mount({ answer });

      await choosePleadings();
      fireEvent.click(
        await screen.findByRole("button", { name: messages.common.save }),
      );

      await waitFor(() => expect(server.openChanges).toEqual([false]));
      expect(toasts.mock.calls.map(([toast]) => toast)).toEqual([
        {
          type: "warning",
          title: save.title,
          description: messages.common.notConfirmed,
        },
      ]);
      expect(server.creates).toHaveLength(1);
    } finally {
      toasts.mockRestore();
    }
  },
);

test("a save pressed again after a lost answer asks for the first run", async () => {
  const toasts = spyOn(stellaToast, "add").mockImplementation(() => "toast");
  let lost = true;
  try {
    const server = mount({
      answer: (runs) => {
        if (lost) {
          lost = false;
          throw new TypeError("Failed to fetch");
        }
        return runs.start({
          status: "completed",
          outcome: "created",
          link: null,
        });
      },
    });

    await choosePleadings();
    const press = async () =>
      fireEvent.click(
        await screen.findByRole("button", { name: messages.common.save }),
      );
    await press();
    await waitFor(() => expect(toasts).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(server.queryClient.isMutating()).toBe(0));
    expect(server.openChanges).toEqual([]);
    await press();
    await waitFor(() => expect(server.openChanges).toEqual([false]));

    expect(server.keys).toEqual([
      expect.any(String),
      server.keys.at(0) ?? "no key",
    ]);
    expect(server.creates.at(1)).toEqual(server.creates.at(0));
  } finally {
    toasts.mockRestore();
  }
});

test("leaving while a save goes on stops asking about it and reports nothing", async () => {
  const toasts = spyOn(stellaToast, "add").mockImplementation(() => "toast");
  try {
    const server = mount({
      answer: (runs) => runs.start({ status: "running" }),
    });

    await choosePleadings();
    fireEvent.click(
      await screen.findByRole("button", { name: messages.common.save }),
    );
    await waitFor(() => expect(server.runReads()).toBe(1));
    server.unmount();
    await waitFor(() => expect(server.queryClient.isMutating()).toBe(0));

    expect(server.runReads()).toBe(1);
    expect(server.openChanges).toEqual([]);
    expect(toasts).not.toHaveBeenCalled();
  } finally {
    toasts.mockRestore();
  }
});

test("a replacement Versions tab keeps the save's refusal and accepts a retry", async () => {
  const pending = Promise.withResolvers<undefined>();
  let first = true;
  const server = mount({
    hosted: true,
    answer: async (runs) => {
      if (first) {
        first = false;
        await pending.promise;
        return runs.start({
          status: "refused",
          error: { status: 409, code: SHAREPOINT_REFUSAL_CODE.nameTaken },
        });
      }
      return runs.start({
        status: "completed",
        outcome: "created",
        link: null,
      });
    },
  });
  const launcher = screen.getByRole("button", { name: save.title });
  fireEvent.click(launcher);
  await choosePleadings();
  fireEvent.click(
    await screen.findByRole("button", { name: messages.common.save }),
  );
  await waitFor(() => expect(server.creates).toHaveLength(1));

  server.replaceField();
  expect(launcher.isConnected).toBe(false);
  pending.resolve(undefined);
  expect((await screen.findByRole("alert")).textContent).toBe(
    messages.errors.apiCodes.sharepointNameTaken,
  );

  fireEvent.change(screen.getByRole("textbox", { name: save.fileName }), {
    target: { value: "Engagement letter (2)" },
  });
  fireEvent.click(screen.getByRole("button", { name: messages.common.save }));
  await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
  expect(server.creates.map(({ body }) => body)).toEqual([
    expect.objectContaining({ fileName: FILE_NAME }),
    expect.objectContaining({ fileName: "Engagement letter (2).docx" }),
  ]);
});

test("a name the folder already holds stays on the field and keeps the dialog open", async () => {
  const server = mount({
    refusal: { status: 409, code: SHAREPOINT_REFUSAL_CODE.nameTaken },
  });

  await choosePleadings();
  fireEvent.click(
    await screen.findByRole("button", { name: messages.common.save }),
  );

  expect((await screen.findByRole("alert")).textContent).toBe(
    messages.errors.apiCodes.sharepointNameTaken,
  );
  expect(server.creates).toHaveLength(1);
  expect(server.openChanges).toEqual([]);

  // A new name clears the refusal.
  await act(async () => {
    fireEvent.change(screen.getByRole("textbox", { name: save.fileName }), {
      target: { value: "Engagement letter (2)" },
    });
  });
  expect(screen.queryByRole("alert")).toBeNull();
});

test("asks who will read the file when the organization does, and saves once confirmed", async () => {
  const server = mount({ accessPolicy: SHAREPOINT_ACCESS_POLICY.warn });

  await choosePleadings();
  fireEvent.click(
    await screen.findByRole("button", { name: messages.common.save }),
  );

  const warning = await screen.findByRole("region", {
    name: messages.sharepoint.accessWarning.title,
  });
  expect(
    await within(warning).findByText(
      messages.sharepoint.accessWarning.audience.allMembers,
    ),
  ).toBeDefined();
  expect(within(warning).getByText(READER.name)).toBeDefined();
  expect(server.creates).toHaveLength(1);
  expect(server.openChanges).toEqual([]);

  fireEvent.click(screen.getByRole("button", { name: messages.common.save }));

  await waitFor(() => expect(server.openChanges).toEqual([false]));
  expect(server.creates.map(({ body }) => body)).toEqual([
    {
      destination: {
        type: SHAREPOINT_LINK_DESTINATION.folder,
        driveId: DRIVE.id,
        parentItemId: PLEADINGS.id,
      },
      fileName: FILE_NAME,
    },
    {
      destination: {
        type: SHAREPOINT_LINK_DESTINATION.folder,
        driveId: DRIVE.id,
        parentItemId: PLEADINGS.id,
      },
      fileName: FILE_NAME,
      confirmAccessWarning: true,
    },
  ]);
});

test("going back from the question saves nothing and keeps the chosen name", async () => {
  const server = mount({ accessPolicy: SHAREPOINT_ACCESS_POLICY.warn });

  await choosePleadings();
  fireEvent.change(
    await screen.findByRole("textbox", { name: save.fileName }),
    { target: { value: "Engagement letter (signed)" } },
  );
  fireEvent.click(screen.getByRole("button", { name: messages.common.save }));
  await screen.findByRole("region", {
    name: messages.sharepoint.accessWarning.title,
  });
  fireEvent.click(screen.getByRole("button", { name: messages.common.back }));

  expect(
    await screen.findByRole("textbox", { name: save.fileName }),
  ).toHaveProperty("value", "Engagement letter (signed)");
  expect(server.creates).toHaveLength(1);
  expect(server.openChanges).toEqual([]);
});

test("an extensionless file cannot acquire an extension when renamed", async () => {
  const server = mount({ fileName: "Notes" });
  await choosePleadings();
  const input = await screen.findByRole("textbox", { name: save.fileName });
  fireEvent.change(input, { target: { value: "Notes.v2" } });
  const button = screen.getByRole("button", { name: messages.common.save });
  expect(button.getAttribute("aria-disabled")).toBe("true");
  fireEvent.click(button);
  expect(server.creates).toEqual([]);
  fireEvent.change(input, { target: { value: "Notes v2" } });
  expect(isDisabledControl(button)).toBe(false);
});

test("a name SharePoint would refuse is caught before saving", async () => {
  const server = mount({});

  await choosePleadings();
  fireEvent.change(
    await screen.findByRole("textbox", { name: save.fileName }),
    { target: { value: "Letter." } },
  );

  expect((await screen.findByRole("alert")).textContent).toBe(
    save.nameProblem.trailingDot,
  );
  fireEvent.click(screen.getByRole("button", { name: messages.common.save }));
  expect(server.creates).toEqual([]);
});

test("a member who granted reading only reconnects to allow saving files", async () => {
  const assign = spyOn(window.location, "assign").mockImplementation(() => {});
  try {
    const server = mount({ grant: "read" });

    expect(await screen.findByText(save.writeNotGranted)).toBeDefined();
    expect(
      screen.queryByRole("button", {
        name: messages.sharepoint.picker.myOneDrive,
      }),
    ).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: messages.common.reconnect }),
    );

    await waitFor(() => expect(assign).toHaveBeenCalledWith(AUTHORIZE_URL));
    expect(server.connects).toEqual([
      { capabilities: ["files.read", "files.readwrite"] },
    ]);
  } finally {
    assign.mockRestore();
  }
});

test("a member not connected yet connects with the grant to save files", async () => {
  const assign = spyOn(window.location, "assign").mockImplementation(() => {});
  try {
    const server = mount({ grant: null });

    fireEvent.click(
      await screen.findByRole("button", { name: messages.common.connect }),
    );

    await waitFor(() => expect(assign).toHaveBeenCalledWith(AUTHORIZE_URL));
    expect(server.connects).toEqual([
      { capabilities: ["files.read", "files.readwrite"] },
    ]);
  } finally {
    assign.mockRestore();
  }
});

test("where the organization does not let members save files, nothing is offered", async () => {
  mount({ grant: "read", writeAllowed: false });

  expect(
    await screen.findByText(messages.errors.apiCodes.sharepointWriteNotGranted),
  ).toBeDefined();
  for (const name of [messages.common.connect, messages.common.reconnect]) {
    expect(screen.queryByRole("button", { name })).toBeNull();
  }
});
