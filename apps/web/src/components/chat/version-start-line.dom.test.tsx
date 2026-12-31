import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { AskedVersion } from "@/components/chat/version-change.logic";

GlobalRegistrator.register({ url: "http://localhost:3000/chat" });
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
const messages = (await import("@/i18n/langs/en.json")).default;
const { useInspectorTabsStore } =
  await import("@/components/inspector/inspector-tabs-store");
const { toSafeId } = await import("@/lib/safe-id");
const { fieldFileOptions } =
  await import("@/lib/workspaces/queries/entity-versions");
const { VersionStartLine } = await import("./version-start-line");

afterEach(() => {
  cleanup();
  useInspectorTabsStore.setState({ tabs: [], activeId: null });
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const WORKSPACE_ID = "01a14063-8701-7101-8768-774f6e586c01";
const VERSION_2 = {
  entityId: toSafeId<"entity">("01a14063-8701-7101-8768-774f6e586c00"),
  fieldId: toSafeId<"field">("01a14063-8701-7101-8768-774f6e586c12"),
  versionId: toSafeId<"entityVersion">("01a14063-8701-7101-8768-774f6e586c22"),
  versionNumber: 2,
  shownAs: "current",
} satisfies AskedVersion;
const FILE = {
  fieldId: VERSION_2.fieldId,
  propertyId: toSafeId<"property">("01a14063-8701-7101-8768-774f6e586c32"),
  fileName: "lease.docx",
  mimeType: "application/pdf",
  sizeBytes: 1200,
  encrypted: false,
  pdfFileId: null,
};

type LineOptions = {
  file: typeof FILE | null;
  openFileFieldId?: string;
  version?: AskedVersion | undefined;
};

const renderLine = (options: LineOptions) => {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Number.POSITIVE_INFINITY } },
  });
  client.setQueryData(
    fieldFileOptions({ workspaceId: WORKSPACE_ID, ...VERSION_2 }).queryKey,
    {
      entityVersionId: VERSION_2.versionId,
      versionNumber: VERSION_2.versionNumber,
      file: options.file,
    },
  );
  const router = createRouter({
    history: createMemoryHistory(),
    routeTree: createRootRoute(),
  });
  return render(
    <QueryClientProvider client={client}>
      <RouterContextProvider router={router}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <VersionStartLine
            openFileFieldId={options.openFileFieldId}
            version={"version" in options ? options.version : VERSION_2}
            workspaceId={WORKSPACE_ID}
          />
        </IntlProvider>
      </RouterContextProvider>
    </QueryClientProvider>,
  );
};

test("the words open exactly the version they name", async () => {
  const line = renderLine({ file: FILE, openFileFieldId: "another-file" });

  fireEvent.click(
    line.getByRole("button", { name: "Open version 2 of the document" }),
  );

  await waitFor(() => {
    expect(useInspectorTabsStore.getState().activeId).toBe(VERSION_2.fieldId);
  });
});

test("the version on screen is named without a button", () => {
  const line = renderLine({
    file: FILE,
    openFileFieldId: VERSION_2.fieldId,
  });

  expect(line.queryByRole("button")).toBeNull();
  expect(
    line.getByText("Document version 2").getAttribute("aria-current"),
  ).toBe("true");
});

test("a version without a file to open keeps its name", () => {
  const line = renderLine({ file: null, openFileFieldId: "another-file" });

  expect(line.queryByRole("button")).toBeNull();
  expect(
    line.getByText("Document version 2").getAttribute("aria-current"),
  ).toBeNull();
});

test("no line stands where the version stays the same", () => {
  expect(
    renderLine({ file: FILE, version: undefined }).container.textContent,
  ).toBe("");
});
