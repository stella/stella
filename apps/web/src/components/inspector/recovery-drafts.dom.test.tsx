import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { ZipArchive } from "@stll/docx-core/zip";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import arabic from "@/i18n/langs/ar.json";
import messages from "@/i18n/langs/en.json";
import type { RecoveryDraft } from "@/lib/workspaces/queries/entity-versions";
import { observeDownloads } from "@/testing/browser-download.test-fixtures";

GlobalRegistrator.register({ url: "http://localhost:3000" });
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });
const { stellaToast } = await import("@stll/ui/toast");
const { cleanup, render, fireEvent, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { toSafeId } = await import("@/lib/safe-id");
const { roleOptions } = await import("@/lib/auth-queries");
const { RecoveryDrafts } = await import("./recovery-drafts");

const workspaceId = "019a0000-0000-7000-8000-000000000101";
const entityId = "019a0000-0000-7000-8000-000000000102";
const path = `/v1/entities/${workspaceId}/entity/${entityId}/recovery-drafts`;
const user = {
  activeOrganizationId: "organization",
  email: "member@example.test",
  id: "member",
  name: "Rosa Villalba",
  preferredName: null,
  image: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};
const clients: InstanceType<typeof QueryClient>[] = [];

afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) {
    client.clear();
  }
  mock.restore();
});

afterAll(async () => await unregisterDomEnvironment());

const mount = (
  role: "member" | "admin",
  reply: (request: Request) => Response | Promise<Response>,
  locale: "ar" | "en" = "en",
  listed: string | null = entityId,
) => {
  const client = new QueryClient();
  clients.push(client);
  client.setQueryData(roleOptions.queryKey, role);
  const calls: string[] = [];
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (
        input: Parameters<typeof globalThis.fetch>[0],
        init?: Parameters<typeof globalThis.fetch>[1],
      ) => {
        const request = new Request(input, init);
        calls.push(`${request.method} ${new URL(request.url).pathname}`);
        return reply(request);
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  const view = render(
    <IntlProvider
      locale={locale}
      messages={locale === "ar" ? arabic : messages}
      timeZone="UTC"
    >
      <FormattingProvider locale={locale} timeZone="UTC">
        <AuthenticatedUserProvider user={user}>
          <QueryClientProvider client={client}>
            <RecoveryDrafts workspaceId={workspaceId} entityId={listed} />
          </QueryClientProvider>
        </AuthenticatedUserProvider>
      </FormattingProvider>
    </IntlProvider>,
  );
  return { view, calls, client };
};

const savedDraft = (fileName: string, id: string) =>
  ({
    id: toSafeId<"desktopEditSession">(id),
    fileName,
    sizeBytes: 2048,
    checkpointedAt: "2026-04-04T12:15:00Z",
    expiresAt: "2026-05-04T13:15:00Z",
    startedFromVersion: 3,
  }) satisfies RecoveryDraft;

const OWN = savedDraft(
  "Own notes.docx",
  "019a0000-0000-7000-8000-000000000104",
);
const OF_OTHERS = savedDraft(
  "Lease option.docx",
  "019a0000-0000-7000-8000-000000000105",
);

test("a member sees their own drafts, and a new role lists anew", async () => {
  let drafts = [OWN];
  const { calls, client, view } = mount("member", () =>
    Response.json({ drafts }),
  );
  await view.findByText(OWN.fileName);
  expect(view.getByText("Started from version 3").textContent).toBe(
    "Started from version 3",
  );

  drafts = [OWN, OF_OTHERS];
  client.setQueryData(roleOptions.queryKey, "owner");
  await view.findByText(OF_OTHERS.fileName);

  drafts = [OWN];
  client.setQueryData(roleOptions.queryKey, "member");
  await waitFor(() =>
    expect(view.queryByText(OF_OTHERS.fileName) === null).toBe(true),
  );
  expect(calls.slice(0, 2)).toEqual([`GET ${path}`, `GET ${path}`]);
});

test("a refused list says so", async () => {
  const { calls, view } = mount(
    "member",
    () => Response.json({ message: "Forbidden" }, { status: 403 }),
    "ar",
  );
  await view.findByText(arabic.fileDetail.recoveryDraftsFailed);
  expect(calls).toEqual([`GET ${path}`]);
});

test("the matter's list asks for the whole matter and says when it is empty", async () => {
  const { calls, view } = mount(
    "member",
    () => Response.json({ drafts: [] }),
    "en",
    null,
  );
  await view.findByText(messages.fileDetail.recoveryDraftsEmpty);
  expect(calls).toEqual([`GET /v1/entities/${workspaceId}/recovery-drafts`]);
});

test("a draft on the matter's page says until when it is kept, and the rest behind its name", async () => {
  const { view } = mount(
    "member",
    () => Response.json({ drafts: [OWN], nextCursor: null }),
    "en",
    null,
  );
  const name = await view.findByRole("button", { name: OWN.fileName });
  expect(view.getByRole("listitem").textContent).toBe(
    `${OWN.fileName}Kept until May 4, 2026${messages.common.download}`,
  );

  fireEvent.click(name);
  await view.findByText("Started from version 3");
  expect(view.getByText(/^Saved Apr 4, 2026/u).textContent).toContain("kB");
});

test("drafts beyond the first page are loaded on request", async () => {
  const cursors: (string | null)[] = [];
  const { view } = mount(
    "member",
    (request) => {
      const cursor = new URL(request.url).searchParams.get("cursor");
      cursors.push(cursor);
      return Response.json(
        cursor === null
          ? { drafts: [OWN], nextCursor: "next" }
          : { drafts: [OF_OTHERS], nextCursor: null },
      );
    },
    "en",
    null,
  );
  await view.findByText(OWN.fileName);
  expect(view.queryByText(OF_OTHERS.fileName) === null).toBe(true);

  fireEvent.click(view.getByRole("button", { name: messages.common.loadMore }));
  await view.findByText(OF_OTHERS.fileName);
  expect(view.getByText(OWN.fileName).textContent).toBe(OWN.fileName);
  expect(
    view.queryByRole("button", { name: messages.common.loadMore }) === null,
  ).toBe(true);
  expect(cursors).toEqual([null, "next"]);
});

test("a refresh of the list finishes before further drafts are loaded", async () => {
  const refreshed = Promise.withResolvers<Response>();
  const cursors: (string | null)[] = [];
  const { client, view } = mount(
    "member",
    async (request) => {
      cursors.push(new URL(request.url).searchParams.get("cursor"));
      return cursors.length === 1
        ? Response.json({ drafts: [OWN], nextCursor: "next" })
        : await refreshed.promise;
    },
    "en",
    null,
  );
  await view.findByText(OWN.fileName);

  const refresh = client.invalidateQueries();
  await waitFor(() => expect(cursors).toEqual([null, null]));
  fireEvent.click(view.getByRole("button", { name: messages.common.loadMore }));
  refreshed.resolve(
    Response.json({ drafts: [OF_OTHERS, OWN], nextCursor: "next" }),
  );
  await refresh;

  await view.findByText(OF_OTHERS.fileName);
  expect(cursors).toEqual([null, null]);
});

test.each(["clean", "hidden text"])(
  "an admin retries a refused draft download, and a draft that is no longer listed cannot be saved (%s)",
  async (content) => {
    const zip = new ZipArchive();
    zip.set(
      "word/document.xml",
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Option expires in July.</w:t></w:r></w:p></w:body></w:document>',
    );
    if (content === "hidden text") {
      zip.set(
        "word/styles.xml",
        '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:style><w:rPr><w:vanish/></w:rPr></w:style></w:styles>',
      );
    }
    const bytes = await zip.generate({ compression: "store" });
    const draft = {
      id: toSafeId<"desktopEditSession">(
        "019a0000-0000-7000-8000-000000000103",
      ),
      fileName: "Lease option.docx",
      sizeBytes: bytes.byteLength,
      checkpointedAt: "2026-04-04T12:15:00Z",
      expiresAt: "2026-05-04T13:15:00Z",
      startedFromVersion: null,
    } satisfies RecoveryDraft;
    const name = `draft-${draft.id}-${draft.fileName}`;
    using downloads = observeDownloads();
    const toast = spyOn(stellaToast, "add").mockReturnValue("failure");
    const warning = spyOn(stellaToast, "warning").mockReturnValue("inspection");
    const close = spyOn(stellaToast, "close").mockImplementation(
      () => undefined,
    );
    let refused = true;
    let drafts: RecoveryDraft[] = [draft];
    const { calls, view, client } = mount("admin", (request) => {
      if (new URL(request.url).pathname === path) {
        return Response.json({ drafts });
      }
      if (refused) {
        return Response.json({ message: "Forbidden" }, { status: 403 });
      }
      return new Response(bytes.buffer, {
        headers: {
          "Content-Type": DOCX_MIME_TYPE,
          "Content-Disposition": `attachment; filename="${name}"`,
        },
      });
    });
    await view.findByText(draft.fileName);
    expect(calls).toEqual([`GET ${path}`]);
    const button = view.getByRole("button", { name: messages.common.download });
    fireEvent.click(button);
    await waitFor(() => {
      expect(toast).toHaveBeenCalled();
      expect(button.getAttribute("aria-busy")).not.toBe("true");
      expect(button.getAttribute("aria-disabled")).not.toBe("true");
      expect(isDisabledControl(button)).toBe(false);
    });
    expect(downloads.clicks).toEqual([]);
    refused = false;
    fireEvent.click(button);
    if (content === "clean") {
      const file = await waitFor(() => downloads.singleBlob(name));
      expect(await file.arrayBuffer()).toEqual(bytes.buffer);
    } else {
      await waitFor(() => expect(warning).toHaveBeenCalledTimes(1));
      expect(downloads.clicks).toEqual([]);
    }
    expect(calls).toEqual([
      `GET ${path}`,
      `GET ${path}/${draft.id}`,
      `GET ${path}/${draft.id}`,
    ]);
    // The draft is somebody else's, so a member's list leaves it out.
    drafts = [];
    client.setQueryData(roleOptions.queryKey, "member");
    await waitFor(() =>
      expect(view.queryByText(draft.fileName) === null).toBe(true),
    );
    expect(
      view.queryByRole("button", { name: messages.common.download }),
    ).toBeNull();
    if (content === "hidden text") {
      await waitFor(() => expect(close).toHaveBeenCalledWith("inspection"));
      // A click already dispatched to the warning must also fail closed.
      const onClick =
        warning.mock.calls.at(0)?.[1]?.action?.onClick ??
        panic("Missing draft review action");
      const confirmation = render(
        <button type="button" onClick={onClick}>
          {messages.common.download}
        </button>,
      );
      fireEvent.click(confirmation.getByRole("button"));
      expect(downloads.clicks).toEqual([]);
    }
  },
);
