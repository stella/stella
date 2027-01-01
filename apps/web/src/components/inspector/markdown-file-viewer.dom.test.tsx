import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, jest, mock, spyOn, test } from "bun:test";
import * as fc from "fast-check";

import { API_VERSION_CONFLICT_ERROR_CODE } from "@stll/api-contract";
import {
  MARKDOWN_MIME_TYPE,
  PDF_MIME_TYPE,
} from "@stll/api-contract/mime-types";
import type { MarkdownHybridEditorHandle } from "@stll/markdown-editor";
import { assertProperty } from "@stll/property-testing";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { restoreRealTimers } from "@stll/property-testing/fake-timers";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import { fileLinkAnswer } from "@/__fixtures__/file-link-answer";
import { isSafeMarkdownPreviewImageSrc } from "@/components/markdown-preview.logic";
import type { LeaveAnswer, LeaveQuestion } from "@/hooks/open-work";
import englishMessages from "@/i18n/langs/en.json";
import { browserStorage } from "@/lib/account/browser-storage";
import type { api } from "@/lib/api";
import { openIsolatedWindow } from "@/lib/open-isolated-window";
import { toSafeId } from "@/lib/safe-id";

import type { FileTab } from "./inspector-store-types";

// The transport answers stand in for the API's: each is pinned to the answer
// the typed client reads, so a fixture cannot omit a field the client uses.
type ApiAnswer<Call extends (...args: never[]) => Promise<{ data: unknown }>> =
  NonNullable<Awaited<ReturnType<Call>>["data"]>;
type EntityRoutes = ReturnType<typeof api.entities>;

const localArea = () =>
  browserStorage("local") ?? panic("Test requires local browser storage");

const NativeBroadcastChannel = globalThis.BroadcastChannel;
GlobalRegistrator.register({ url: "http://localhost:3000" });
window.BroadcastChannel = NativeBroadcastChannel;
Object.defineProperty(window.navigator, "userAgent", {
  configurable: true,
  value: "Macintosh; Mac OS X",
});
// happy-dom omits the legacy browser commands the EditContext polyfill wraps.
Object.assign(document, {
  execCommand: () => false,
  queryCommandEnabled: () => false,
  queryCommandSupported: () => false,
  queryCommandState: () => false,
  queryCommandValue: () => "",
});
const React = await import("react");
const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { onlineManager, QueryClientProvider } =
  await import("@tanstack/react-query");
const { createAppQueryClient } = await import("@/lib/react-query");
const { IntlProvider, useTranslations } = await import("use-intl");
const { useInspectorTabsStore } = await import("./inspector-tabs-store");
const originalFetch = globalThis.fetch;
const requests: {
  expectedFieldId: FormDataEntryValue | null;
  file: File;
  answer: ReturnType<typeof Promise.withResolvers<Response>>;
}[] = [];
let publishedText = "Server text";
let theirMimeType: string = MARKDOWN_MIME_TYPE;
/** The document after someone else saved it, as a refused save reads it. */
const entityAnswer = () =>
  ({
    hasUnsavedCopies: false,
    entityId: toSafeId<"entity">("entity"),
    kind: "document",
    name: "original.md",
    currentVersionId: toSafeId<"entityVersion">("their-version"),
    currentVersionNumber: 1,
    currentVersionCreatedAt: "2026-01-01T00:00:00.000Z",
    currentVersionReference: null,
    extractionFileFieldId: null,
    emailFilingRefusal: null,
    fields: [
      {
        id: toSafeId<"field">("their-field"),
        propertyId: toSafeId<"property">("property"),
        content: {
          type: "file",
          version: 1,
          id: "their-file",
          fileName: "original.md",
          mimeType: theirMimeType,
          sizeBytes: 10,
          sha256Hex: "",
          encrypted: false,
          pdfFileId: null,
        },
      },
    ],
  }) satisfies ApiAnswer<ReturnType<EntityRoutes["entity"]>["get"]>;
let storageFails = false;
globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes("/upload-version")) {
      if (!(init?.body instanceof FormData)) {
        throw new TypeError("Expected a version FormData body");
      }
      const file = init.body.get("file");
      if (!(file instanceof File)) {
        throw new TypeError("Expected a Markdown file");
      }
      const answer = Promise.withResolvers<Response>();
      requests.push({
        expectedFieldId: init.body.get("expectedFieldId"),
        file,
        answer,
      });
      return await answer.promise;
    }
    if (url.includes("/rename")) {
      if (typeof init?.body !== "string") {
        throw new TypeError("Expected a rename JSON body");
      }
      const { name } = JSON.parse(init.body);
      return Response.json({
        entityId: toSafeId<"entity">("entity"),
        name,
        file: { fieldId: toSafeId<"field">("field"), fileName: name },
      } satisfies ApiAnswer<EntityRoutes["rename"]["patch"]>);
    }
    if (url.endsWith("/entity/entity")) {
      return Response.json(entityAnswer());
    }
    if (url.includes("/url/")) {
      return Response.json(
        fileLinkAnswer({
          fileName: "original.md",
          mimeType: "text/markdown",
          presignedUrl: "https://storage.example.test/markdown",
        }),
      );
    }
    if (url === "https://storage.example.test/markdown") {
      if (storageFails) {
        return new Response("Storage unavailable", { status: 503 });
      }
      return new Response(publishedText);
    }
    throw new TypeError(`Unexpected transport: ${url}`);
  },
  { preconnect: originalFetch.preconnect },
);

const {
  dropMarkdownDraft,
  hasMarkdownDraft,
  keepMarkdownDraft,
  markdownDraft,
} = await import("./markdown-drafts");
const { registerOpenWorkQuestion } = await import("@/hooks/open-work");
const { settleBeforeSessionChange } = await import("@/hooks/settle-open-work");
const { pageWorkUnderWay } = await import("@/lib/account/page-work");
const { useMarkdownFileDraft } = await import("./use-markdown-file-draft");
const { MarkdownFileViewer, MarkdownDraftActions } =
  await import("./markdown-file-viewer");
const { filesKeys, textFileOptions } = await import("@/lib/files/queries");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { useRenameEntity } = await import("@/lib/workspaces/mutations/entities");
// Load the real browser engine before installing fake timers (lazy loading may
// otherwise schedule its mount beyond the test's explicit debounce advances).
const { MarkdownHybridEditor } = await import("@stll/markdown-editor/impl");

const fileTab: FileTab = {
  type: "pdf",
  id: "field",
  entityId: "entity",
  workspaceId: "matter",
  label: "original.md",
  fileName: "original.md",
  mimeType: "text/markdown",
  pdfFileId: null,
};

const Panel = ({ tab }: { tab: FileTab }) => {
  const t = useTranslations();
  const draft = useMarkdownFileDraft({
    tab,
    isMarkdownDisplay: true,
    filePropertyId: "property",
  });
  const rename = useRenameEntity();
  return (
    <>
      <MarkdownFileViewer draft={draft} readOnly={false} tabId={tab.id} />
      <MarkdownDraftActions draft={draft} />
      <button
        type="button"
        onClick={() =>
          rename.mutate({
            workspaceId: tab.workspaceId,
            entityId: tab.entityId,
            name: "renamed.md",
          })
        }
      >
        {t("common.rename")}
      </button>
    </>
  );
};
const Inspector = () => {
  const t = useTranslations();
  const [hidden, setHidden] = React.useState(false);
  const tab = useInspectorTabsStore((state) => state.tabs.at(0));
  if (tab?.type !== "pdf") {
    throw new TypeError("Expected a file tab");
  }
  return (
    <>
      <button type="button" onClick={() => setHidden(!hidden)}>
        {t("common.close")}
      </button>
      {!hidden && <Panel key={tab.renderId ?? tab.id} tab={tab} />}
    </>
  );
};

const mount = async () => {
  useInspectorTabsStore.getState().openFile(fileTab);
  const client = createAppQueryClient();
  client.setDefaultOptions({
    ...client.getDefaultOptions(),
    queries: { retry: false, staleTime: Infinity },
  });
  client.setQueryData(
    filesKeys.textByFieldId({ workspaceId: "matter", fieldId: "field" }),
    {
      text: publishedText,
      fileId: "file",
      fileName: "original.md",
      mimeType: "text/markdown",
      originalMimeType: "text/markdown",
    },
  );
  const view = render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={englishMessages}>
        <AuthenticatedUserProvider
          user={{
            activeOrganizationId: "org",
            id: "user",
            email: "editor@example.test",
            image: null,
            name: "Editor",
            preferredName: null,
            timezoneId: "UTC",
            wordEditShortcut: null,
          }}
        >
          <Inspector />
        </AuthenticatedUserProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  await waitFor(() =>
    expect(view.container.querySelector(".md-editor") === null).toBe(false),
  );
  jest.useFakeTimers();
  return { ...view, client };
};

// Drive the real controller through its browser input boundary, replacing the
// entire source so model content and the rendered blocks can both be asserted.
const editorContext = (container: HTMLElement) => {
  const element = container.querySelector(".md-editor");
  if (!(element instanceof HTMLElement) || !("editContext" in element)) {
    throw new TypeError("Expected the mounted EditContext");
  }
  const context = element.editContext;
  if (
    !(context instanceof EventTarget) ||
    !("text" in context) ||
    typeof context.text !== "string"
  ) {
    throw new TypeError("Expected the EditContext source");
  }
  return { target: context, text: context.text };
};
const edit = (container: HTMLElement, text: string) => {
  const context = editorContext(container);
  act(() => {
    context.target.dispatchEvent(
      Object.assign(new Event("textupdate"), {
        text,
        updateRangeStart: 0,
        updateRangeEnd: context.text.length,
        selectionStart: text.length,
        selectionEnd: text.length,
      }),
    );
  });
};
const advance = async (ms: number) => {
  await act(async () => jest.advanceTimersByTime(ms));
  await act(async () => {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  });
};
const restoreRealTimersWithPendingRequest = () => {
  // Flush short UI cleanup without advancing as far as the API's live 30s
  // total deadline. restoreRealTimers() deliberately drains every timer.
  restoreRealTimers({ advanceMs: 1000 });
};
const startTransport = async () => {
  // Eden's browser multipart path uses two FileReader timer stages. Each
  // stage is scheduled after an async continuation, independently of debounce.
  await advance(1);
  await advance(1);
  await advance(1);
  expect(requests).toHaveLength(1);
};
/**
 * Answer the pending publication, then wait for the panel the new version
 * mounts: it has no editor until its text query has loaded the new field.
 */
const publish = async (client: ReturnType<typeof createAppQueryClient>) => {
  const request = requests.at(0);
  if (!request) {
    throw new TypeError("Expected a publication request");
  }
  publishedText = await request.file.text();
  const published = Promise.withResolvers<undefined>();
  const unsubscribe = useInspectorTabsStore.subscribe(({ tabs }) => {
    if (tabs.at(0)?.id === "next-field") {
      published.resolve(undefined);
    }
  });
  try {
    await act(async () => {
      request.answer.resolve(
        Response.json({
          fieldId: toSafeId<"field">("next-field"),
          versionId: toSafeId<"entityVersion">("version"),
          versionNumber: 2,
        } satisfies ApiAnswer<EntityRoutes["upload-version"]["post"]>),
      );
      await published.promise;
    });
  } finally {
    unsubscribe();
  }
  expect(useInspectorTabsStore.getState().tabs.at(0)?.id).toBe("next-field");
  // Joins the remounted panel's own fetch of the new field's text.
  await act(async () => {
    await client.query(
      textFileOptions({ workspaceId: "matter", fieldId: "next-field" }),
    );
  });
};

afterEach(async () => {
  restoreRealTimers();
  // A save nobody answered would be under way in the next test too.
  for (const { answer } of requests) {
    answer.resolve(
      Response.json({ message: "Publication refused" }, { status: 409 }),
    );
  }
  await waitFor(() => expect(pageWorkUnderWay().size).toBe(0));
  await act(async () => cleanup());
  requests.length = 0;
  publishedText = "Server text";
  theirMimeType = MARKDOWN_MIME_TYPE;
  dropMarkdownDraft("their-field");
  storageFails = false;
  useInspectorTabsStore.setState({ tabs: [], activeId: null });
  localArea().clear();
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  await unregisterDomEnvironment();
});

test("publication captures the displayed source inside the debounce interval", async () => {
  const view = await mount();
  edit(view.container, "Draft A");
  await advance(400);
  edit(view.container, "Draft B");
  fireEvent.click(view.getByRole("button", { name: "Save" }));
  await startTransport();
  restoreRealTimersWithPendingRequest();
  expect(await requests.at(0)?.file.text()).toBe("Draft B");
  // The query client notifies on a zero-delay timer; the fake clock flushes it.
  jest.useFakeTimers();
  await publish(view.client);
  await advance(0);
  expect(view.container.textContent).toContain("Draft B");
  expect(view.queryByRole("button", { name: "Save" }) === null).toBe(true);
});

// Mount an immediate and a default editor on real timers, then install fake
// timers for the debounce assertions.
const mountEmissionEditors = async () => {
  const immediateChanges: string[] = [];
  const debouncedChanges: string[] = [];
  const immediate = render(
    <IntlProvider locale="en" messages={englishMessages}>
      <MarkdownHybridEditor
        markdown="Original instructions"
        allowsImageSource={isSafeMarkdownPreviewImageSrc}
        label="Markdown source"
        onOpenLink={openIsolatedWindow}
        changeEmission="immediate"
        onMarkdownChange={(text) => {
          immediateChanges.push(text);
        }}
      />
    </IntlProvider>,
  );
  const debounced = render(
    <IntlProvider locale="en" messages={englishMessages}>
      <MarkdownHybridEditor
        markdown="Original instructions"
        allowsImageSource={isSafeMarkdownPreviewImageSrc}
        label="Markdown source"
        onOpenLink={openIsolatedWindow}
        onMarkdownChange={(text) => {
          debouncedChanges.push(text);
        }}
      />
    </IntlProvider>,
  );
  await waitFor(() => {
    expect(immediate.container.querySelector(".md-editor") === null).toBe(
      false,
    );
    expect(debounced.container.querySelector(".md-editor") === null).toBe(
      false,
    );
  });
  jest.useFakeTimers();
  return { immediate, debounced, immediateChanges, debouncedChanges };
};

test("immediate editor changes reach the host before navigation while default editors debounce", async () => {
  const { immediate, debounced, immediateChanges, debouncedChanges } =
    await mountEmissionEditors();
  expect(immediateChanges).toEqual([]);
  expect(debouncedChanges).toEqual([]);

  edit(immediate.container, "Revised instructions");
  edit(debounced.container, "Revised instructions");
  expect(immediateChanges).toEqual(["Revised instructions"]);
  expect(debouncedChanges).toEqual([]);

  await advance(399);
  expect(debouncedChanges).toEqual([]);
  await advance(1);
  expect(debouncedChanges).toEqual(["Revised instructions"]);
});

test.each([true, false])(
  "publication locks the model until settlement (success=%s) and resumes editing",
  async (succeeded) => {
    const view = await mount();
    edit(view.container, "Draft B");
    await advance(400);
    fireEvent.click(view.getByRole("button", { name: "Save" }));
    await startTransport();
    edit(view.container, "Draft C");
    await advance(400);
    expect(view.container.textContent).toContain("Draft B");
    expect(view.container.textContent).not.toContain("Draft C");
    expect(
      view
        .getByRole("button", { name: "Cancel" })
        .getAttribute("aria-disabled"),
    ).toBe("true");
    expect(view.container.querySelector(".md-readonly-toggle")).toBeNull();
    const editor = view.container.querySelector(".md-editor");
    if (!(editor instanceof HTMLElement)) {
      throw new TypeError("Expected the mounted editor");
    }
    expect(editor.getAttribute("aria-keyshortcuts")).toBe("Control+M");
    expect(editor.getAttribute("aria-description")).toContain("Tab");
    fireEvent.keyDown(editor, { key: "e", metaKey: true });
    edit(view.container, "Draft C");
    expect(view.container.textContent).not.toContain("Draft C");
    if (succeeded) {
      await publish(view.client);
      await advance(0);
      expect(view.container.querySelector(".md-editor") === null).toBe(false);
    } else {
      await act(async () =>
        requests
          .at(0)
          ?.answer.resolve(
            Response.json({ message: "Publication refused" }, { status: 409 }),
          ),
      );
      await advance(0);
      expect(
        isDisabledControl(view.getByRole("button", { name: "Save" })),
      ).toBe(false);
    }
    edit(view.container, "Draft C");
    await advance(400);
    expect(view.container.textContent).toContain("Draft C");
    expect(isDisabledControl(view.getByRole("button", { name: "Save" }))).toBe(
      false,
    );
  },
);

test("cancel restores the model and cancels a pending emission before later input", async () => {
  const view = await mount();
  edit(view.container, "Draft A");
  await advance(400);
  edit(view.container, "Cancelled B");
  fireEvent.click(view.getByRole("button", { name: "Cancel" }));
  expect(view.container.textContent).toContain("Server text");
  expect(view.container.textContent).not.toContain("Cancelled B");
  await advance(400);
  expect(view.queryByRole("button", { name: "Save" })).toBeNull();
  const context = editorContext(view.container);
  expect(context.text).toBe("Server text");
  act(() => {
    context.target.dispatchEvent(
      Object.assign(new Event("textupdate"), {
        text: " appended",
        updateRangeStart: 11,
        updateRangeEnd: 11,
        selectionStart: 20,
        selectionEnd: 20,
      }),
    );
  });
  await advance(400);
  fireEvent.click(view.getByRole("button", { name: "Save" }));
  await startTransport();
  restoreRealTimersWithPendingRequest();
  expect(await requests.at(0)?.file.text()).toBe("Server text appended");
});

test("a failed background refetch keeps the retained draft publishable", async () => {
  const view = await mount();
  edit(view.container, "Draft A");
  await advance(400);
  restoreRealTimers();
  storageFails = true;
  await act(async () =>
    view.client.refetchQueries({
      queryKey: filesKeys.textByFieldId({
        workspaceId: "matter",
        fieldId: "field",
      }),
    }),
  );
  await waitFor(() =>
    expect(view.container.querySelector(".md-editor") === null).toBe(true),
  );
  fireEvent.click(view.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(requests).toHaveLength(1));
  expect(await requests.at(0)?.file.text()).toBe("Draft A");
});

test("rename metadata owns the name used by subsequent publication", async () => {
  const view = await mount();
  edit(view.container, "Draft A");
  await advance(400);
  restoreRealTimers();
  fireEvent.click(view.getByRole("button", { name: "Rename" }));
  await waitFor(() =>
    expect(useInspectorTabsStore.getState().tabs.at(0)).toMatchObject({
      fileName: "renamed.md",
      label: "renamed.md",
    }),
  );
  fireEvent.click(view.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(requests).toHaveLength(1));
  expect(requests.at(0)?.file.name).toBe("renamed.md");
  await publish(view.client);
  expect(useInspectorTabsStore.getState().tabs.at(0)).toMatchObject({
    id: "next-field",
    fileName: "renamed.md",
    label: "renamed.md",
  });
});

test("publication settlement preserves metadata confirmed while it was pending", async () => {
  const view = await mount();
  edit(view.container, "Draft A");
  await advance(400);
  fireEvent.click(view.getByRole("button", { name: "Save" }));
  await startTransport();
  restoreRealTimersWithPendingRequest();
  fireEvent.click(view.getByRole("button", { name: "Rename" }));
  await waitFor(() =>
    expect(useInspectorTabsStore.getState().tabs.at(0)).toMatchObject({
      label: "renamed.md",
      fileName: "renamed.md",
    }),
  );
  await publish(view.client);
  expect(useInspectorTabsStore.getState().tabs.at(0)).toMatchObject({
    id: "next-field",
    label: "renamed.md",
    fileName: "renamed.md",
  });
});

test("editor resets are fixed points for source and pending notifications", async () => {
  await assertProperty(
    "editor resets are fixed points for source and pending notifications",
    fc.property(fc.string(), async (source) => {
      const handle = React.createRef<MarkdownHybridEditorHandle>();
      const changes: string[] = [];
      const view = render(
        <IntlProvider locale="en" messages={englishMessages}>
          <MarkdownHybridEditor
            ref={handle}
            markdown="Server text"
            allowsImageSource={isSafeMarkdownPreviewImageSrc}
            label="Markdown source"
            onOpenLink={openIsolatedWindow}
            onMarkdownChange={(next) => {
              changes.push(next);
            }}
          />
        </IntlProvider>,
      );
      jest.useFakeTimers();
      edit(view.container, "Pending edit");
      act(() => handle.current?.resetMarkdown(source));
      act(() => handle.current?.resetMarkdown(source));
      expect(handle.current?.captureForSave()).toBe(source);
      // The imperative snapshot locks synchronously, before a host can commit
      // its pending-state render, and covers every generated source string.
      edit(view.container, "Later edit");
      expect(handle.current?.captureForSave()).toBe(source);
      await advance(400);
      expect(changes).toEqual([source, source]);
      await act(async () => view.unmount());
      expect(changes).toEqual([source, source]);
      restoreRealTimers();
    }),
    { numRuns: 25 },
  );
});

test("a closed and reopened panel shows and saves the unsaved draft", async () => {
  const view = await mount();
  edit(view.container, "Draft B");
  await advance(400);
  fireEvent.click(view.getByRole("button", { name: "Close" }));
  await advance(1);
  expect(view.container.querySelector(".md-editor") === null).toBe(true);
  fireEvent.click(view.getByRole("button", { name: "Close" }));
  await advance(1);
  expect(view.container.textContent).toContain("Draft B");
  fireEvent.click(view.getByRole("button", { name: "Save" }));
  await startTransport();
  restoreRealTimersWithPendingRequest();
  expect(await requests.at(0)?.file.text()).toBe("Draft B");
});

test("a panel mounted again during the upload cannot save a second time", async () => {
  const view = await mount();
  edit(view.container, "Draft B");
  await advance(400);
  fireEvent.click(view.getByRole("button", { name: "Save" }));
  await startTransport();
  fireEvent.click(view.getByRole("button", { name: "Close" }));
  await advance(1);
  fireEvent.click(view.getByRole("button", { name: "Close" }));
  await advance(1);
  expect(
    view.getByRole("button", { name: "Save" }).getAttribute("aria-disabled"),
  ).toBe("true");
  fireEvent.click(view.getByRole("button", { name: "Save" }));
  await advance(1);
  await advance(1);
  await advance(1);
  expect(requests).toHaveLength(1);
  restoreRealTimersWithPendingRequest();
  await publish(view.client);
  expect(hasMarkdownDraft("field")).toBe(false);
});

test("text typed during the upload stays unsaved over the new version", async () => {
  const view = await mount();
  edit(view.container, "Draft B");
  await advance(400);
  fireEvent.click(view.getByRole("button", { name: "Save" }));
  await startTransport();
  act(() => keepMarkdownDraft("field", "Draft C"));
  restoreRealTimersWithPendingRequest();
  await publish(view.client);
  expect(hasMarkdownDraft("field")).toBe(false);
  expect(markdownDraft("next-field")).toBe("Draft C");
});

test("a refused save keeps the text, compared with the file someone else saved", async () => {
  const view = await mount();
  edit(view.container, "Draft B");
  await advance(400);
  fireEvent.click(view.getByRole("button", { name: "Save" }));
  await startTransport();
  expect(requests.at(0)?.expectedFieldId).toBe("field");
  restoreRealTimersWithPendingRequest();

  publishedText = "Their text";
  await act(async () => {
    requests.at(0)?.answer.resolve(
      Response.json(
        {
          code: API_VERSION_CONFLICT_ERROR_CODE,
          message: "Document changed while you were editing.",
        },
        { status: 409 },
      ),
    );
  });
  await waitFor(() =>
    expect(useInspectorTabsStore.getState().tabs.at(0)?.id).toBe("their-field"),
  );
  expect(hasMarkdownDraft("field")).toBe(false);
  expect(markdownDraft("their-field")).toBe("Draft B");
  await waitFor(() => {
    expect(view.container.textContent).toContain("Draft B");
    expect(view.container.textContent).toContain("Their text");
  });

  await waitFor(() =>
    expect(isDisabledControl(view.getByRole("button", { name: "Save" }))).toBe(
      false,
    ),
  );
  fireEvent.click(view.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(requests).toHaveLength(2));
  expect(requests.at(1)?.expectedFieldId).toBe("their-field");
  expect(await requests.at(1)?.file.text()).toBe("Draft B");
});

test.each(["a draft of its own", "another format"])(
  "a refused save leaves the text where it is when the newer file has %s",
  async (obstacle) => {
    const view = await mount();
    if (obstacle === "another format") {
      theirMimeType = PDF_MIME_TYPE;
    } else {
      keepMarkdownDraft("their-field", "Draft over theirs");
    }
    edit(view.container, "Draft B");
    await advance(400);
    fireEvent.click(view.getByRole("button", { name: "Save" }));
    await startTransport();
    restoreRealTimersWithPendingRequest();
    await act(async () => {
      requests.at(0)?.answer.resolve(
        Response.json(
          {
            code: API_VERSION_CONFLICT_ERROR_CODE,
            message: "Document changed while you were editing.",
          },
          { status: 409 },
        ),
      );
    });
    await waitFor(() =>
      expect(
        isDisabledControl(view.getByRole("button", { name: "Save" })),
      ).toBe(false),
    );

    expect(useInspectorTabsStore.getState().tabs.at(0)?.id).toBe("field");
    expect(markdownDraft("field")).toBe("Draft B");
    expect(markdownDraft("their-field")).toBe(
      obstacle === "another format" ? undefined : "Draft over theirs",
    );
  },
);

test("a save without a connection is sent at once instead of waiting", async () => {
  const view = await mount();
  edit(view.container, "Draft B");
  await advance(400);
  onlineManager.setOnline(false);
  try {
    fireEvent.click(view.getByRole("button", { name: "Save" }));
    await startTransport();
  } finally {
    onlineManager.setOnline(true);
  }
  restoreRealTimersWithPendingRequest();
});

const askToLeave = (answer: LeaveAnswer) => {
  const ask = mock(async ({ readRisk }: LeaveQuestion) => {
    expect(readRisk()).not.toBeNull();
    return await Promise.resolve(answer);
  });
  const unregister = registerOpenWorkQuestion({
    ask,
    showWait: () => () => undefined,
  });
  return { ask, unregister };
};

/** Has the text of the open file on its way to the server. */
const startSave = async () => {
  const view = await mount();
  edit(view.container, "Draft B");
  await advance(400);
  restoreRealTimers();
  fireEvent.click(view.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(requests).toHaveLength(1));
  return view;
};

test("a session change waits until a saved text is settled, and asks nothing", async () => {
  await startSave();
  const { ask, unregister } = askToLeave("stay");
  try {
    const change = mock(async () => await Promise.resolve("changed"));
    const outcome = settleBeforeSessionChange(change);
    const reading = Promise.withResolvers<undefined>();
    const rest = Promise.withResolvers<undefined>();
    // The answer has begun, which says that the text is stored; the rest of
    // it is still to come.
    const body = new ReadableStream<Uint8Array>(
      {
        pull: async (controller) => {
          reading.resolve(undefined);
          await rest.promise;
          controller.enqueue(
            new TextEncoder().encode(
              JSON.stringify({
                fieldId: toSafeId<"field">("next-field"),
                versionId: toSafeId<"entityVersion">("version"),
                versionNumber: 2,
              } satisfies ApiAnswer<EntityRoutes["upload-version"]["post"]>),
            ),
          );
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    requests
      .at(0)
      ?.answer.resolve(
        new Response(body, { headers: { "content-type": "application/json" } }),
      );
    await act(async () => await reading.promise);
    expect([...pageWorkUnderWay()]).toEqual(["write"]);
    expect(change).not.toHaveBeenCalled();
    expect(ask).not.toHaveBeenCalled();
    expect(markdownDraft("field")).toBe("Draft B");

    await act(async () => {
      rest.resolve(undefined);
      expect(await outcome).toEqual({ type: "ran", result: "changed" });
    });
    expect(ask).not.toHaveBeenCalled();
    expect(hasMarkdownDraft("field")).toBe(false);
  } finally {
    unregister();
  }
});

test("a session change asks about a text whose save never answers", async () => {
  await startSave();
  const { ask, unregister } = askToLeave("stay");
  const limit = spyOn(AbortSignal, "timeout").mockImplementation(() =>
    AbortSignal.abort(),
  );
  try {
    const change = mock(async () => await Promise.resolve("changed"));
    expect(await settleBeforeSessionChange(change)).toEqual({ type: "stayed" });
    expect(ask.mock.calls.map(([{ readRisk }]) => readRisk())).toEqual([
      "unfinished-work",
    ]);
    expect(change).not.toHaveBeenCalled();
    expect(markdownDraft("field")).toBe("Draft B");
    expect([...pageWorkUnderWay()]).toEqual(["write"]);
  } finally {
    limit.mockRestore();
    unregister();
  }
});
