import type { PropsWithChildren } from "react";

import { afterAll, afterEach, expect, test } from "bun:test";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

registerDomEnvironment({ url: "http://localhost:3000" });
const previousFetch = globalThis.fetch;
const onItsWay = async () => await Promise.withResolvers<Response>().promise;
const refused = async () =>
  Response.json({ message: "Not available" }, { status: 400 });
// Everything known is seeded; what is not stays on its way unless a test
// answers it.
let answer: () => Promise<Response> = onItsWay;
globalThis.fetch = Object.assign(async () => await answer(), {
  preconnect: previousFetch.preconnect,
});

const { act, cleanup, fireEvent, render, renderHook, waitFor, within } =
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
const { default: messages } = await import("@/i18n/langs/en.json");
const { useInspectorTabsStore } = await import("./inspector-tabs-store");
const { useLockedEditAttemptStore } = await import("./locked-edit-attempt");
const { OlderVersionNotice } = await import("./older-version-notice");
const { useIsCurrentVersion, useIsOlderVersion } =
  await import("./shown-version");
const { entityOptions } = await import("@/lib/workspaces/queries/entities");
const { entityVersionsOptions, fieldFileOptions } =
  await import("@/lib/workspaces/queries/entity-versions");

const DOCUMENT = { workspaceId: "matter", entityId: "entity" } as const;
const PROPERTY_ID = "property";
const fieldOf = (version: number) => `field-${String(version)}`;

const client = new QueryClient({
  defaultOptions: { queries: { retry: false, staleTime: Infinity } },
});

afterEach(() => {
  cleanup();
  answer = onItsWay;
  client.clear();
  useInspectorTabsStore.setState({ activeId: null, tabs: [] });
});
afterAll(async () => {
  globalThis.fetch = previousFetch;
  await unregisterDomEnvironment();
});

const seed = (key: readonly unknown[], data: unknown) =>
  client.setQueryData(key, data);

const setCurrent = (current: number) => {
  seed(entityOptions(DOCUMENT.workspaceId, DOCUMENT.entityId).queryKey, {
    fields: [{ id: fieldOf(current), propertyId: PROPERTY_ID }],
    currentVersionNumber: current,
  });
  seed(
    entityVersionsOptions({ ...DOCUMENT, filePropertyId: PROPERTY_ID })
      .queryKey,
    {
      currentVersionId: `version-${String(current)}`,
      olderCursor: null,
      versions: Array.from({ length: current }, (_, index) => ({
        id: `version-${String(index + 1)}`,
        versionNumber: index + 1,
        file: {
          fieldId: fieldOf(index + 1),
          fileName: "Lease.docx",
          mimeType: DOCX_MIME_TYPE,
          propertyId: PROPERTY_ID,
        },
      })),
    },
  );
};

const setNumberOf = (version: number) =>
  seed(fieldFileOptions({ ...DOCUMENT, fieldId: fieldOf(version) }).queryKey, {
    versionNumber: version,
    file: null,
  });

const show = (version: number) => {
  const router = createRouter({
    history: createMemoryHistory(),
    routeTree: createRootRoute(),
  });
  return render(
    <QueryClientProvider client={client}>
      <RouterContextProvider router={router}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <OlderVersionNotice
            {...DOCUMENT}
            fieldId={fieldOf(version)}
            filePropertyId={PROPERTY_ID}
          />
        </IntlProvider>
      </RouterContextProvider>
    </QueryClientProvider>,
  );
};

test("the current version has no line above it", () => {
  setCurrent(3);
  setNumberOf(3);
  expect(show(3).container.textContent).toBe("");
});

test("an older version names itself and the current one, also after a new save", async () => {
  setCurrent(3);
  setNumberOf(2);
  const view = show(2);
  expect(view.getByRole("status").textContent).toContain(
    "Version 2. Version 3 is current.",
  );
  act(() => setCurrent(4));
  await waitFor(() =>
    expect(view.getByRole("status").textContent).toContain(
      "Version 2. Version 4 is current.",
    ),
  );
});

test("a version just saved is not called older before the document names it", () => {
  setCurrent(3);
  setNumberOf(4);
  expect(show(4).container.textContent).toBe("");
});

test("no number is guessed while it is on its way", async () => {
  setCurrent(3);
  const view = show(2);
  expect(view.container.textContent).toBe("");
  act(() => {
    setNumberOf(2);
  });
  await waitFor(() => expect(view.getByRole("status")).toBeDefined());
});

test("the action puts the current file in place of the older one", async () => {
  setCurrent(3);
  setNumberOf(2);
  const view = show(2);
  await act(async () => {
    fireEvent.click(
      view.getByRole("button", { name: messages.fileDetail.openCurrent }),
    );
    await Promise.resolve();
  });
  expect(useInspectorTabsStore.getState().tabs.map(({ id }) => id)).toEqual([
    fieldOf(3),
  ]);
});

test("while the document loads, a file is neither current nor older", async () => {
  const shown = { ...DOCUMENT, fieldId: fieldOf(3) };
  const { result } = renderHook(
    () => [useIsCurrentVersion(shown), useIsOlderVersion(shown)],
    {
      wrapper: ({ children }: PropsWithChildren) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    },
  );
  expect(result.current).toEqual([false, false]);
  act(() => setCurrent(3));
  await waitFor(() => expect(result.current).toEqual([true, false]));
});

const age = (version: number) => {
  const shown = { ...DOCUMENT, fieldId: fieldOf(version) };
  return renderHook(
    () => ({
      isCurrent: useIsCurrentVersion(shown),
      isOlder: useIsOlderVersion(shown),
    }),
    {
      wrapper: ({ children }: PropsWithChildren) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    },
  ).result;
};

test("a number that cannot be read is said, and read again on request", async () => {
  setCurrent(3);
  answer = refused;
  const known = age(2);
  const view = show(2);
  await waitFor(() =>
    expect(view.getByRole("status").textContent).toContain(
      messages.fileDetail.versionUnknown,
    ),
  );
  // The server decides on a document edit; pages and text stay locked.
  expect(known.current).toEqual({ isCurrent: false, isOlder: false });
  answer = async () => Response.json({ versionNumber: 2, file: null });
  fireEvent.click(view.getByRole("button", { name: messages.common.tryAgain }));
  await waitFor(() =>
    expect(view.getByRole("status").textContent).toContain(
      "Version 2. Version 3 is current.",
    ),
  );
  expect(known.current).toEqual({ isCurrent: false, isOlder: true });
});

test("closing the line about a failed read leaves the one about an older version", async () => {
  setCurrent(3);
  answer = refused;
  const view = show(2);
  await waitFor(() =>
    expect(view.getByRole("status").textContent).toContain(
      messages.fileDetail.versionUnknown,
    ),
  );
  fireEvent.click(view.getByRole("button", { name: messages.common.close }));
  expect(view.queryByRole("status")).toBeNull();
  act(() => {
    setNumberOf(2);
  });
  await waitFor(() =>
    expect(view.container.textContent).toContain(
      "Version 2. Version 3 is current.",
    ),
  );
});

test("a document that cannot be read keeps its text locked and is read again on request", async () => {
  answer = refused;
  const known = age(3);
  const view = show(3);
  await waitFor(() =>
    expect(view.getByRole("status").textContent).toContain(
      messages.fileDetail.versionUnknown,
    ),
  );
  expect(known.current).toEqual({ isCurrent: false, isOlder: false });
  answer = async () =>
    Response.json({
      fields: [{ id: fieldOf(3), propertyId: PROPERTY_ID }],
      currentVersionNumber: 3,
    });
  fireEvent.click(view.getByRole("button", { name: messages.common.tryAgain }));
  await waitFor(() => expect(view.queryByRole("status") === null).toBe(true));
  expect(known.current).toEqual({ isCurrent: true, isOlder: false });
});

test("an older version is named when the list of versions cannot be read", async () => {
  setCurrent(3);
  setNumberOf(2);
  client.removeQueries({
    queryKey: entityVersionsOptions({
      ...DOCUMENT,
      filePropertyId: PROPERTY_ID,
    }).queryKey,
  });
  answer = refused;
  const view = show(2);
  expect(view.getByRole("status").textContent).toContain(
    "Version 2. Version 3 is current.",
  );
  await waitFor(() =>
    expect(
      view.getByRole("button", { name: messages.common.tryAgain }),
    ).toBeDefined(),
  );
});

test("the line can be closed, comes back on an attempt, and when the version is opened again", () => {
  setCurrent(3);
  setNumberOf(2);
  const view = show(2);
  const close = () =>
    fireEvent.click(view.getByRole("button", { name: messages.common.close }));
  close();
  expect(view.queryByRole("status")).toBeNull();
  const attempt = (version: number) =>
    act(() => useLockedEditAttemptStore.getState().report(fieldOf(version)));
  attempt(1);
  expect(view.queryByRole("status")).toBeNull();
  attempt(2);
  expect(view.getByRole("status")).toBeDefined();
  attempt(1);
  expect(view.getByRole("status")).toBeDefined();
  close();
  view.unmount();
  expect(show(2).getByRole("status")).toBeDefined();
});

test("closing the line in one place leaves it in another", () => {
  setCurrent(3);
  setNumberOf(2);
  const page = show(2);
  const panel = show(2);
  fireEvent.click(
    within(page.container).getByRole("button", { name: messages.common.close }),
  );
  panel.unmount();
  expect(page.container.textContent).toBe("");
});

test("a list that does not know the current version yet can be read again", () => {
  setCurrent(3);
  setNumberOf(2);
  seed(entityOptions(DOCUMENT.workspaceId, DOCUMENT.entityId).queryKey, {
    fields: [{ id: fieldOf(4), propertyId: PROPERTY_ID }],
    currentVersionNumber: 4,
  });
  const view = show(2);
  expect(view.getByRole("status").textContent).toContain(
    "Version 2. Version 4 is current.",
  );
  expect(
    view.getByRole("button", { name: messages.common.tryAgain }),
  ).toBeDefined();
});
