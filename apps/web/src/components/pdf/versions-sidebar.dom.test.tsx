import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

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

const mount = (
  reply: (request: Request) => Response | Promise<Response>,
  shown: Version = version,
) => {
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
            <VersionsSidebar
              currentFieldId={fieldId}
              currentVersionId={version.id}
              entityId={entityId}
              onSwitchVersion={() => undefined}
              versions={[shown]}
              workspaceId={workspaceId}
            />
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

  fireEvent.contextMenu(view.getByText("v1"));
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

test("a version says what its file was called on upload", () => {
  const { getByText } = mount(refusal);
  expect(getByText("Uploaded as scan-0042.pdf")).toBeTruthy();
});
