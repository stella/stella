import type { ComponentProps } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { VERSION_NOTES_UNREAD_ERROR_CODE } from "@stll/api-contract/error";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { Version } from "@/components/pdf/versions-sidebar";
import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000" });
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });
const { stellaToast } = await import("@stll/ui/toast");
const { cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { roleOptions } = await import("@/lib/auth-queries");
const { VersionsSidebar } = await import("./versions-sidebar");

const workspaceId = "019a0000-0000-7000-8000-000000000201";
const entityId = "019a0000-0000-7000-8000-000000000202";
const fieldId = "019a0000-0000-7000-8000-000000000204";
const version = {
  id: "019a0000-0000-7000-8000-000000000203",
  versionNumber: 1,
  stamp: null,
  label: null,
  description: null,
  diffWordsAdded: null,
  diffWordsRemoved: null,
  sourceKind: "upload",
  browserDownload: null,
  importOrigin: null,
  unresolvedTrackedChanges: null,
  createdAt: "2026-10-01T12:00:00.000Z",
  author: null,
  file: {
    fieldId,
    propertyId: "019a0000-0000-7000-8000-000000000205",
    fileName: "lease.pdf",
    uploadedFileName: "scan-0042.pdf",
    mimeType: "application/pdf",
    sizeBytes: 3,
  },
} satisfies Version;

const clients: InstanceType<typeof QueryClient>[] = [];
afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) {
    client.clear();
  }
  mock.restore();
});
afterAll(unregisterDomEnvironment);

type Shown = {
  currentVersionId?: string;
  onCompareVersions?: ComponentProps<
    typeof VersionsSidebar
  >["onCompareVersions"];
};

const mount = (
  reply: (request: Request) => Response | Promise<Response>,
  shown: Version = version,
  older: Version[] = [],
  { currentVersionId = version.id, onCompareVersions }: Shown = {},
) => {
  const router = createRouter({
    history: createMemoryHistory(),
    routeTree: createRootRoute(),
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(client);
  client.setQueryData(roleOptions.queryKey, "member");
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (
        input: Parameters<typeof globalThis.fetch>[0],
        init?: Parameters<typeof globalThis.fetch>[1],
      ) => await reply(new Request(input, init)),
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  return render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <AuthenticatedUserProvider
          user={{
            activeOrganizationId: "organization",
            email: "member@example.test",
            id: "member",
            name: "Rosa Villalba",
            preferredName: null,
            image: null,
            timezoneId: "UTC",
            wordEditShortcut: null,
          }}
        >
          <QueryClientProvider client={client}>
            <RouterContextProvider router={router}>
              <VersionsSidebar
                currentFieldId={fieldId}
                currentVersionId={currentVersionId}
                entityId={entityId}
                onCompareVersions={onCompareVersions}
                onSwitchVersion={() => undefined}
                versions={[shown, ...older]}
                workspaceId={workspaceId}
              />
            </RouterContextProvider>
          </QueryClientProvider>
        </AuthenticatedUserProvider>
      </FormattingProvider>
    </IntlProvider>,
  );
};

const refusal = () =>
  Response.json({ message: "Service unavailable" }, { status: 503 });

const chooseFile = (file: File) => {
  const input =
    document.body.querySelector<HTMLInputElement>('input[type="file"]') ??
    panic("Expected the file chooser");
  Object.defineProperty(input, "files", { value: [file] });
  fireEvent.change(input);
};

test("a version that could not be uploaded is reported to the person", async () => {
  const shown = spyOn(stellaToast, "add");
  const paths: string[] = [];
  const view = mount((request) => {
    paths.push(new URL(request.url).pathname);
    return refusal();
  });

  fireEvent.click(view.getByText(messages.fileDetail.uploadNewVersion));
  chooseFile(new File(["pdf"], "lease.pdf", { type: "application/pdf" }));

  await waitFor(() =>
    expect(shown).toHaveBeenCalledWith(
      expect.objectContaining({
        title: messages.workspaces.files.versionUploadFailed,
        type: "error",
      }),
    ),
  );
  expect(paths).toContain(`/v1/uploads/${workspaceId}/presign`);
});

test("a refused label stays in the open editor, and saving it closes the editor", async () => {
  const shown = spyOn(stellaToast, "add");
  const labels: unknown[] = [];
  const view = mount(async (request) => {
    if (new URL(request.url).pathname.endsWith("/recovery-drafts")) {
      return Response.json({ drafts: [], nextCursor: null });
    }
    if (request.method !== "PATCH") {
      return Response.json({});
    }
    labels.push(await request.json());
    return labels.length === 1 ? refusal() : Response.json({});
  });
  const editor = () => view.queryByPlaceholderText(messages.fileDetail.label);
  const submit = () => {
    const form = editor()?.closest("form");
    if (form) {
      fireEvent.submit(form);
    }
  };

  fireEvent.contextMenu(view.getByText(messages.fileDetail.firstVersion));
  await waitFor(() => expect(editor()).not.toBeNull());
  fireEvent.change(editor() ?? panic("Expected the label editor"), {
    target: { value: "Signed by both" },
  });
  submit();
  await waitFor(() =>
    expect(shown).toHaveBeenCalledWith(
      expect.objectContaining({ type: "error" }),
    ),
  );
  // The editor takes the next submit once the refused save has settled.
  await waitFor(() => {
    submit();
    expect(labels).toHaveLength(2);
  });
  await waitFor(() => expect(editor()).toBeNull());
  expect(labels).toEqual([
    { label: "Signed by both" },
    { label: "Signed by both" },
  ]);
});

test("a saved comparison says which tracked changes stayed, and only where some did", () => {
  const { queryByText } = mount(refusal, {
    ...version,
    sourceKind: "comparison",
    unresolvedTrackedChanges: { base: 3, target: 0 },
  });
  expect(
    queryByText(
      "3 tracked changes in the base version could not be accepted or rejected and are still in it.",
    ),
  ).not.toBeNull();
  expect(queryByText(/in the target version/u)).toBeNull();
});

test("deleting a version names the text it would end, and asks again when the server does", async () => {
  const shown = spyOn(stellaToast, "add");
  const questions: unknown[] = [];
  const deletions: unknown[] = [];
  const view = mount(
    async (request) => {
      const { pathname } = new URL(request.url);
      if (pathname === `/v1/entities/${workspaceId}/ending-text`) {
        questions.push(await request.json());
        return Response.json({
          endingText: {
            confirmation: `answer-${questions.length}`,
            documents: 1,
            kept: { own: false, names: ["Eva Malá"], others: 0 },
            keptDays: 30,
            lost: { own: false, names: [], others: 0 },
          },
        });
      }
      if (request.method === "DELETE") {
        deletions.push(await request.json());
        return deletions.length === 1
          ? Response.json(
              { message: "Asked again", code: "unsaved_text_would_end" },
              { status: 409 },
            )
          : Response.json({});
      }
      return Response.json({ drafts: [], nextCursor: null });
    },
    version,
    [{ ...version, id: "019a0000-0000-7000-8000-000000000206" }],
  );
  const words = messages.workspaces.endingText;
  const row =
    view.getAllByText(messages.fileDetail.firstVersion).at(0) ??
    panic("Expected the version");
  fireEvent.contextMenu(row);
  fireEvent.click(await view.findByText(messages.fileDetail.deleteVersion));

  fireEvent.click(
    await view.findByRole("button", { name: words.deleteAnyway }),
  );
  await view.findByText(words.nothingDeletedYet, { exact: false });
  expect(view.getByRole("alertdialog").textContent).toContain(
    "Unpublished changes by \u2068Eva Malá\u2069 are saved here.",
  );
  expect(shown).not.toHaveBeenCalled();
  await waitFor(() => expect(questions).toHaveLength(2));
  fireEvent.click(
    await view.findByRole("button", { name: words.deleteAnyway }),
  );

  await waitFor(() => expect(deletions).toHaveLength(2));
  expect(questions.at(0)).toEqual({ type: "version", versionId: version.id });
  expect(deletions).toEqual([
    { confirmedUnsavedText: "answer-1" },
    { confirmedUnsavedText: "answer-2" },
  ]);
  await waitFor(() =>
    expect(view.queryAllByRole("alertdialog").length).toBe(0),
  );
});

test("a version says what its file was called on upload", () => {
  const { getByText } = mount(refusal);
  expect(getByText("Uploaded as scan-0042.pdf")).toBeTruthy();
});

const DOCX = { mimeType: DOCX_MIME_TYPE, fileName: "lease.docx" };

test("comparing an older version with the current one asks for those two", () => {
  const chosen = mock(() => undefined);
  const older = { ...version, file: { ...version.file, ...DOCX } };
  const newer = (versionNumber: number) => ({
    ...older,
    id: `019a0000-0000-7000-8000-00000000030${String(versionNumber)}`,
    versionNumber,
    file: { ...older.file, fieldId: `field-${String(versionNumber)}` },
  });
  const current = newer(3);
  const view = mount(refusal, older, [newer(2), current], {
    currentVersionId: current.id,
    onCompareVersions: chosen,
  });
  fireEvent.click(view.getByText(messages.fileDetail.compareWithCurrent));
  expect(chosen).toHaveBeenCalledWith({
    baseVersionId: older.id,
    targetVersionId: current.id,
  });
});

test("a summary that could not read the notes says so", async () => {
  const current = {
    ...version,
    versionNumber: 2,
    file: { ...version.file, ...DOCX },
  };
  const older = {
    ...current,
    id: "019a0000-0000-7000-8000-000000000302",
    versionNumber: 1,
    file: { ...current.file, fieldId: "019a0000-0000-7000-8000-000000000303" },
  };
  const view = mount(
    (request) =>
      request.url.includes("summarize")
        ? Response.json(
            {
              code: VERSION_NOTES_UNREAD_ERROR_CODE,
              message: "The notes could not be read",
            },
            { status: 422 },
          )
        : refusal(),
    current,
    [older],
  );
  fireEvent.click(await view.findByText(messages.common.summarizeChanges));
  expect(await view.findByText(messages.fileDetail.notesUnread)).toBeTruthy();
});
