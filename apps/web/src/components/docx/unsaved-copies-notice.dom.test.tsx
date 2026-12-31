import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import messages from "@/i18n/langs/en.json";
import { pageNotices } from "@/lib/account/page-notices";
import type { UnsavedCopy } from "@/lib/workspaces/queries/unsaved-copies";
import { observeDownloads } from "@/testing/browser-download.test-fixtures";

GlobalRegistrator.register({ url: "http://localhost:3000" });
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });
const { stellaToast } = await import("@stll/ui/toast");
const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { toSafeId } = await import("@/lib/safe-id");
const { createEmptyDocument } = await import("@stll/folio-react");
const { encodeState } = await import("./unsaved-copy-file");
const { UnsavedCopiesNotice } = await import("./unsaved-copies-notice");

const workspaceId = "019a0000-0000-7000-8000-000000000101";
const entityId = "019a0000-0000-7000-8000-000000000102";
const documentPath = `/v1/entities/${workspaceId}/entity/${entityId}`;
const path = `${documentPath}/unsaved-copies`;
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
const copy = {
  id: toSafeId<"unsavedDocumentCopy">("019a0000-0000-7000-8000-000000000103"),
  isMainFile: true,
  propertyId: toSafeId<"property">("019a0000-0000-7000-8000-000000000107"),
  fileName: "Lease.docx",
  format: "editor-state",
  keptAt: "2026-04-04T12:15:00Z",
  parentId: null,
  revision: 4,
  sizeBytes: 10,
} satisfies UnsavedCopy;
const { folio } = messages;
const clients: InstanceType<typeof QueryClient>[] = [];

afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) {
    client.clear();
  }
  mock.restore();
});
afterAll(async () => await unregisterDomEnvironment());

type MountOptions = {
  earlier?: UnsavedCopy[];
  hasUnsavedCopies?: boolean;
  refuseOnce?: "document" | "list";
  isMainFile?: boolean;
  fileName?: string;
  canEdit?: boolean;
  copyInHand?: UnsavedCopy["id"];
  opened?: {
    revision: number;
    leave: () => Promise<void>;
    retry: (() => Promise<void>) | null;
  };
  finishEditing?: () => Promise<boolean>;
  reply?: (request: Request) => Response;
};

const mount = ({
  earlier = [],
  hasUnsavedCopies = true,
  refuseOnce,
  isMainFile = true,
  fileName = copy.fileName,
  canEdit = true,
  copyInHand,
  opened,
  finishEditing,
  reply = () => Response.json({ message: "Unexpected" }, { status: 500 }),
}: MountOptions = {}) => {
  const client = new QueryClient();
  clients.push(client);
  const calls: string[] = [];
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (
        input: Parameters<typeof globalThis.fetch>[0],
        init?: Parameters<typeof globalThis.fetch>[1],
      ) => {
        const request = new Request(input, init);
        const { pathname } = new URL(request.url);
        calls.push(`${request.method} ${pathname}`);
        if (
          request.method === "GET" &&
          (pathname === path || pathname === documentPath)
        ) {
          const check = pathname === path ? "list" : "document";
          if (
            check === refuseOnce &&
            calls.filter((call) => call === `GET ${pathname}`).length === 1
          ) {
            return Response.json({ message: "Not found" }, { status: 404 });
          }
          if (pathname === documentPath) {
            return Response.json({ hasUnsavedCopies });
          }
        }
        return request.method === "GET" && pathname === path
          ? Response.json({
              copies: [{ ...copy, isMainFile, fileName }, ...earlier],
              nextCursor: null,
            })
          : reply(request);
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  const view = render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <AuthenticatedUserProvider user={user}>
          <QueryClientProvider client={client}>
            <UnsavedCopiesNotice
              canEdit={canEdit}
              copyInHand={copyInHand ?? null}
              opened={opened}
              entityId={entityId}
              finishEditing={finishEditing ?? null}
              workspaceId={workspaceId}
            />
          </QueryClientProvider>
        </AuthenticatedUserProvider>
      </FormattingProvider>
    </IntlProvider>,
  );
  const button = async (name: string) =>
    await view.findByRole("button", { name });
  const menuItem = async (name: string) => {
    fireEvent.click(await button(messages.common.actions));
    return await view.findByRole("menuitem", { name });
  };
  return { button, calls, view, menuItem, client };
};

test("opening without a copy needs only the document read", async () => {
  const { calls, client, view } = mount({ hasUnsavedCopies: false });
  await waitFor(() => expect(client.isFetching()).toBe(0));
  expect(calls).toEqual([`GET ${documentPath}`]);
  expect(view.queryByText(folio.unsavedCopySafe)).toBeNull();
});

test.each([{ refuseOnce: "document" }, { refuseOnce: "list" }] as const)(
  "a failed $refuseOnce check offers another try",
  async ({ refuseOnce }) => {
    const { view } = mount({ refuseOnce });
    await view.findByText(folio.unsavedCopyCheckFailed);
    expect(view.queryByText(folio.unsavedCopySafe)).toBeNull();
    // A held page refuses the check as well; its own notice says the way on.
    act(() =>
      pageNotices.setState({
        held: { title: "Held", description: undefined },
      }),
    );
    expect(view.queryByText(folio.unsavedCopyCheckFailed)).toBeNull();
    act(() => pageNotices.setState({ held: null }));
    fireEvent.click(
      view.getByRole("button", {
        name: messages.common.retry,
        description: folio.unsavedCopyCheckFailed,
      }),
    );
    await view.findByText(folio.unsavedCopySafe);
    expect(view.queryByText(folio.unsavedCopyCheckFailed)).toBeNull();
  },
);

test("earlier copies are available from the newest notice's menu", async () => {
  const earlier = {
    ...copy,
    id: toSafeId<"unsavedDocumentCopy">("019a0000-0000-7000-8000-000000000106"),
    isMainFile: false,
    fileName: "Earlier.docx",
    revision: 1,
  };
  const { view, menuItem } = mount({ earlier: [earlier] });
  await view.findByText(folio.unsavedCopySafe);
  expect(view.queryByText(/Earlier\.docx/u)).toBeNull();
  fireEvent.click(await menuItem(folio.unsavedCopyShowEarlier));
  await view.findByText(/Earlier\.docx/u);
  expect(view.getAllByText(folio.unsavedCopySafe)).toHaveLength(1);
  await view.findByText(/Earlier copy,/u);
  expect(
    view.getAllByRole("button", { name: messages.clauses.saveAsVersion }),
  ).toHaveLength(1);
});

test("an earlier main file offers a new version only in its menu", async () => {
  const earlier = {
    ...copy,
    id: toSafeId<"unsavedDocumentCopy">("019a0000-0000-7000-8000-000000000106"),
    revision: 1,
  };
  const { view, menuItem, button } = mount({ earlier: [earlier] });
  fireEvent.click(await menuItem(folio.unsavedCopyShowEarlier));
  await view.findByText(/Earlier copy,/u);
  await button(folio.unsavedCopySaveSeparately);
  expect(
    view.getAllByRole("button", { name: messages.clauses.saveAsVersion }),
  ).toHaveLength(1);
  const more =
    view.getAllByRole("button", { name: messages.common.actions }).at(1) ??
    panic("Missing earlier copy menu");
  fireEvent.click(more);
  await view.findByRole("menuitem", { name: messages.clauses.saveAsVersion });
});

test("another file column is named in reading order and offers recovery without replacing the main file", async () => {
  const { button, view } = mount({
    isMainFile: false,
    fileName: "Annex\u202E 2.docx",
  });
  await view.findByText(/saved into \u2068Annex 2\.docx\u2069 on/u);
  await button(folio.unsavedCopySaveSeparately);
  await button(messages.common.download);
  expect(
    view.queryByRole("button", { name: messages.clauses.saveAsVersion }),
  ).toBeNull();
});

test("the author sees the copy and every way to use it", async () => {
  const { button, view, menuItem } = mount();
  await view.findByText(folio.unsavedCopySafe);
  await button(messages.clauses.saveAsVersion);
  await button(messages.common.download);
  await menuItem(folio.unsavedCopySaveSeparately);
  await view.findByRole("menuitem", { name: folio.unsavedCopyDelete });
});

test("somebody who may only read can take the copy out, not save it", async () => {
  const { button, view } = mount({ canEdit: false });
  await button(messages.common.download);
  for (const name of [
    messages.clauses.saveAsVersion,
    folio.unsavedCopySaveSeparately,
  ]) {
    expect(view.queryByRole("button", { name })).toBeNull();
  }
});

test("the text the open editor still shows is not offered as a copy", async () => {
  const { calls, view } = mount({ copyInHand: copy.id });
  await waitFor(() =>
    expect(calls).toEqual([`GET ${documentPath}`, `GET ${path}`]),
  );
  expect(view.queryByText(folio.unsavedCopySafe)).toBeNull();
});

test.each([true, false])(
  "the current private copy offers download and leave after takeover (main %s)",
  async (isMainFile) => {
    const { view, button } = mount({
      copyInHand: copy.id,
      opened: {
        revision: copy.revision,
        leave: async () => await Promise.resolve(),
        retry: null,
      },
      isMainFile,
      hasUnsavedCopies: false,
    });
    await button(messages.common.downloadCopy);
    expect(
      view.getByText(folio.unsavedCopyPrivate, { exact: false }),
    ).toBeDefined();
    expect(
      view.queryByText(folio.unsavedCopyReopen, { exact: false }) !== null,
    ).toBe(isMainFile);
    await button(folio.unsavedCopyLeave);
    expect(view.getAllByRole("button")).toHaveLength(2);
  },
);

test("a different revision is never offered as the copy on screen", async () => {
  const { view } = mount({
    copyInHand: copy.id,
    opened: {
      revision: copy.revision + 1,
      leave: async () => await Promise.resolve(),
      retry: null,
    },
  });
  await view.findByText(folio.unsavedCopyCheckFailed);
  expect(
    view.queryByRole("button", { name: messages.common.downloadCopy }),
  ).toBeNull();
});

test("retry uses the open session without uploading a version", async () => {
  const retry = mock(async () => await Promise.resolve());
  const leave = mock(async () => await Promise.resolve());
  const { button, view } = mount({
    copyInHand: copy.id,
    opened: { revision: copy.revision, retry, leave },
  });
  fireEvent.click(await button(folio.unsavedCopyLeave));
  expect(leave).toHaveBeenCalledTimes(1);
  fireEvent.click(await button(messages.common.tryAgain));
  expect(retry).toHaveBeenCalledTimes(1);
  expect(
    view.queryByRole("button", { name: messages.clauses.saveAsVersion }),
  ).toBeNull();
});

test("a copy in the editor's own form is downloaded as a Word file", async () => {
  using downloads = observeDownloads();
  const warned = spyOn(stellaToast, "add").mockReturnValue("words");
  const { button, calls } = mount({
    reply: (request) =>
      new URL(request.url).searchParams.get("revision") ===
      String(copy.revision)
        ? Response.json({ version: 1, lines: ["Kept text"], document: null })
        : new Response(null, { status: 404 }),
  });
  fireEvent.click(await button(messages.common.download));
  const file = await waitFor(() => downloads.singleBlob(copy.fileName));
  expect(file.type).toBe(DOCX_MIME_TYPE);
  expect(warned.mock.calls.map(([{ title }]): unknown => title)).toEqual([
    folio.unsavedCopyDownloadText,
  ]);
  expect(calls).toContain(`GET ${path}/${copy.id}`);
  expect(calls.some((call) => call.startsWith("DELETE"))).toBe(false);
});

test("a copy whose Word file cannot be built downloads only its words and stays stored", async () => {
  using downloads = observeDownloads();
  const warned = spyOn(stellaToast, "add").mockReturnValue("words");
  const document = encodeState(
    createEmptyDocument({ initialText: "Still here" }),
  );
  const { button, calls } = mount({
    reply: () => Response.json({ version: 1, lines: ["", ""], document }),
  });
  const NativeFile = globalThis.File;
  try {
    globalThis.File = class extends NativeFile {
      constructor(...args: ConstructorParameters<typeof File>) {
        super(...args);
        if (this.type === DOCX_MIME_TYPE) {
          throw new Error("Cannot write Word");
        }
      }
    };
    fireEvent.click(await button(messages.common.download));
    const file = await waitFor(() =>
      downloads.singleBlob(`${copy.fileName}.txt`),
    );
    expect(await file.text()).toBe("Still here");
    expect(warned.mock.calls.map(([{ title }]): unknown => title)).toContain(
      folio.unsavedCopyDownloadText,
    );
    expect(calls.every((call) => call.startsWith("GET"))).toBe(true);
  } finally {
    globalThis.File = NativeFile;
  }
});

test("a refresh keeps the pending version save locked", async () => {
  const finished = Promise.withResolvers<boolean>();
  const finishEditing = mock(async () => await finished.promise);
  const { button, client, view } = mount({
    finishEditing,
    reply: () =>
      Response.json({
        version: 1,
        lines: ["Text"],
        document: encodeState(createEmptyDocument({ initialText: "Text" })),
      }),
  });
  fireEvent.click(await button(messages.clauses.saveAsVersion));
  await waitFor(() => expect(finishEditing).toHaveBeenCalledTimes(1));
  client.setQueriesData(
    { predicate: (query) => query.queryKey.includes("unsaved-copies") },
    {
      copies: [{ ...copy, revision: copy.revision + 1, isMainFile: false }],
      nextCursor: null,
    },
  );
  const next = await button(folio.unsavedCopySaveSeparately);
  const locked = isDisabledControl(next);
  finished.resolve(false);
  await waitFor(() => expect(isDisabledControl(next)).toBe(false));
  expect(locked).toBe(true);
  await view.findByText(folio.unsavedCopySafe);
});

test("a newer copy cancels an open delete confirmation", async () => {
  const { menuItem, calls, view, client } = mount();
  fireEvent.click(await menuItem(folio.unsavedCopyDelete));
  await view.findByText(folio.unsavedCopyDeleteTitle);
  client.setQueriesData(
    { predicate: (query) => query.queryKey.includes("unsaved-copies") },
    { copies: [{ ...copy, revision: copy.revision + 1 }], nextCursor: null },
  );
  await waitFor(() =>
    expect(view.queryByText(folio.unsavedCopyDeleteTitle) === null).toBe(true),
  );
  expect(calls.some((call) => call.startsWith("DELETE"))).toBe(false);
  await view.findByRole("button", { name: messages.common.actions });
});

test("deleting asks first and names the state the person saw", async () => {
  const bodies: Promise<unknown>[] = [];
  const { menuItem, calls, view } = mount({
    reply: (request) => {
      bodies.push(request.json());
      return Response.json({ ok: true });
    },
  });
  fireEvent.click(await menuItem(folio.unsavedCopyDelete));
  await view.findByText(folio.unsavedCopyDeleteTitle);
  expect(calls.some((call) => call.startsWith("DELETE"))).toBe(false);
  const confirm =
    view.getAllByRole("button", { name: folio.unsavedCopyDelete }).at(-1) ??
    panic("Nothing confirms the deletion");
  fireEvent.click(confirm);
  await waitFor(() => expect(calls).toContain(`DELETE ${path}/${copy.id}`));
  expect(await Promise.all(bodies)).toEqual([{ revision: copy.revision }]);
});

test.each([
  { name: messages.clauses.saveAsVersion, finished: true },
  { name: messages.clauses.saveAsVersion, finished: false },
  { name: folio.unsavedCopySaveSeparately, finished: true },
])(
  "a copy that found no other place is never deleted ($name, $finished)",
  async ({ name, finished }) => {
    spyOn(stellaToast, "add").mockReturnValue("failure");
    const finishEditing = mock(async () => finished);
    const { button, calls, view } = mount({
      finishEditing,
      isMainFile: name === messages.clauses.saveAsVersion,
      reply: (request) =>
        new URL(request.url).pathname.endsWith(copy.id)
          ? Response.json({ version: 1, lines: ["Kept text"], document: null })
          : Response.json({ message: "Down" }, { status: 503 }),
    });
    const action = await button(name);
    fireEvent.click(action);
    await waitFor(() => expect(calls).toContain(`GET ${path}/${copy.id}`));
    await waitFor(() => expect(isDisabledControl(action)).toBe(false));
    expect(calls.some((call) => call.startsWith("DELETE"))).toBe(false);
    await view.findByText(folio.unsavedCopySafe);
  },
);

/** Answers a version upload; everything else is the copy or its deletion. */
const acceptVersion = (state: unknown) => (request: Request) => {
  const { pathname } = new URL(request.url);
  if (pathname.endsWith("/presign")) {
    return Response.json({
      uploadId: "019a0000-0000-7000-8000-000000000104",
      url: "https://storage.example.test/version",
      headers: {},
    });
  }
  if (pathname === "/version") {
    return new Response(null, { status: 200 });
  }
  if (pathname.endsWith("/finalize")) {
    return Response.json({
      finalizedResult: {
        type: "entity_version",
        entityId,
        entityVersionId: "019a0000-0000-7000-8000-000000000105",
        versionNumber: 2,
        fileId: "019a0000-0000-7000-8000-000000000106",
        fileName: copy.fileName,
      },
    });
  }
  return pathname.endsWith(copy.id) && request.method === "GET"
    ? Response.json(state)
    : Response.json({ ok: true });
};

test.each([
  {
    holds: "the document",
    document: encodeState(createEmptyDocument({ initialText: "Kept text" })),
    deleted: true,
  },
  { holds: "its words alone", document: null, deleted: false },
])(
  "a saved version ends the copy only when it has $holds ($deleted)",
  async ({ document, deleted }) => {
    const toasts = spyOn(stellaToast, "add").mockReturnValue("toast");
    const { button, calls } = mount({
      reply: acceptVersion({ version: 1, lines: ["Kept text"], document }),
    });
    fireEvent.click(await button(messages.clauses.saveAsVersion));
    await waitFor(() =>
      expect(toasts.mock.calls.map(([{ title }]): unknown => title)).toContain(
        deleted
          ? messages.workspaces.files.versionUploaded
          : folio.unsavedCopyWordsOnly,
      ),
    );
    await waitFor(() =>
      expect(calls.includes(`DELETE ${path}/${copy.id}`)).toBe(deleted),
    );
  },
);
