import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
const { act, cleanup, createEvent, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { registerTypedText } = await import("@/hooks/typed-text");
const { holdUnsavedWork } = await import("@/hooks/use-unsaved-work");
const { default: messages } = await import("@/i18n/langs/en.json");
const { createRootCaughtErrorHandler } =
  await import("@/lib/analytics/root-caught-error");
const { installPreloadErrorRecovery } =
  await import("@/lib/preload-error-recovery");
const { FramePart, framePart } = await import("./frame-part");

afterEach(cleanup);
afterAll(async () => {
  await unregisterDomEnvironment();
});

const { common, workspaces } = messages;
const failed = () =>
  new TypeError("Failed to fetch dynamically imported module");

const mount = (
  place: "inline" | "quiet" | { partLabel: "workspaces.partSearch" },
  dirty = true,
) => {
  const load = mock(async () => ({ default: () => <div>{common.done}</div> }));
  load.mockRejectedValueOnce(failed()).mockRejectedValueOnce(failed());
  const Part = framePart(load, place);
  const captureError = mock(() => undefined);
  const saved = mock((_value: string) => undefined);
  const page = render(
    <IntlProvider locale="en" messages={messages}>
      <textarea
        dir="ltr"
        aria-label="Draft"
        onBlur={(event) => saved(event.currentTarget.value)}
      />
      <Part />
    </IntlProvider>,
    { onCaughtError: createRootCaughtErrorHandler(() => ({ captureError })) },
  );
  const editor = page.getByRole("textbox");
  if (dirty) {
    fireEvent.input(editor, { target: { value: "Edited draft" } });
  }
  return { page, editor, saved, load, captureError };
};

for (const { place } of [
  { place: "quiet" },
  { place: "inline" },
  { place: "named" },
] as const) {
  test(`a failed ${place} part keeps the editor mounted and usable`, async () => {
    const release = holdUnsavedWork("document-docx-editor");
    const reload = spyOn(window.location, "reload").mockImplementation(
      () => undefined,
    );
    try {
      const { page, editor, saved, captureError, load } = mount(
        place === "named" ? { partLabel: "workspaces.partSearch" } : place,
      );
      await waitFor(() => expect(captureError).toHaveBeenCalledTimes(1));
      if (place === "quiet") {
        expect(page.queryByRole("alert")).toBeNull();
      } else {
        const alert = await page.findByRole("alert");
        expect(alert.textContent).toContain(
          place === "inline" ? common.partLoadFailed : workspaces.partSearch,
        );
        fireEvent.click(page.getByRole("button", { name: common.retry }));
        const again = await page.findByRole("button", { name: common.reload });
        expect(page.getByRole("alert").textContent).toContain(
          common.partSaveReload,
        );
        expect(load).toHaveBeenCalledTimes(2);
        expect(captureError).toHaveBeenCalledTimes(2);
        expect(reload).not.toHaveBeenCalled();
        const address = window.location.href;
        fireEvent.click(again);
        expect(window.location.href).toBe(address);
        expect(reload).toHaveBeenCalledTimes(1);
      }
      expect(page.getByDisplayValue("Edited draft")).toBe(editor);
      fireEvent.blur(editor);
      expect(saved).toHaveBeenLastCalledWith("Edited draft");
    } finally {
      reload.mockRestore();
      release();
    }
  });
}

test("a second failed load asks to save text held by a registered field", async () => {
  const { page, editor } = mount("inline");
  const release = registerTypedText(() => editor.isConnected);
  try {
    fireEvent.click(await page.findByRole("button", { name: common.retry }));
    await page.findByRole("button", { name: common.reload });
    expect(page.getByRole("alert").textContent).toContain(
      common.partSaveReload,
    );
  } finally {
    release();
  }
});

test("a second failed load asks to save a half-typed invoice line first", async () => {
  installPreloadErrorRecovery();
  window.history.replaceState(null, "", "/invoices/example");
  try {
    const { page, editor, saved } = mount("inline", false);
    editor.focus();
    const input = createEvent.input(editor, {
      target: { value: "Review of the draft agr" },
    });
    fireEvent(
      editor,
      Object.defineProperty(input, "isTrusted", { value: true }),
    );
    fireEvent.click(await page.findByRole("button", { name: common.retry }));
    await page.findByRole("button", { name: common.reload });
    expect(saved).not.toHaveBeenCalled();
    expect(page.getByDisplayValue("Review of the draft agr")).toBe(editor);
    expect(page.getByRole("alert").textContent).toContain(
      common.partSaveReload,
    );
  } finally {
    window.history.replaceState(null, "", "/");
  }
});

test("a second failed load without unsaved changes asks only for a reload", async () => {
  const { page } = mount("inline", false);
  fireEvent.click(await page.findByRole("button", { name: common.retry }));
  await page.findByRole("button", { name: common.reload });
  expect(page.getByRole("alert").textContent).toContain(common.partReload);
  expect(page.getByRole("alert").textContent).not.toContain(
    common.partSaveReload,
  );
});

test("the failed inspector's real rail opens the retry and folds again", async () => {
  const { useState } = await import("react");
  const { InspectorLoadFailure } =
    await import("./inspector/inspector-load-failure");
  const load = mock(async () => ({ default: () => <div>{common.done}</div> }));
  load.mockRejectedValueOnce(failed());
  const captureError = mock(() => undefined);
  const Dock = () => {
    const [expanded, setExpanded] = useState(false);
    return (
      <FramePart
        load={load}
        props={{}}
        place={{
          wrap: (notice) => (
            <InspectorLoadFailure
              expanded={expanded}
              onToggle={() => setExpanded(!expanded)}
            >
              {notice}
            </InspectorLoadFailure>
          ),
        }}
      />
    );
  };
  const page = render(
    <IntlProvider locale="en" messages={messages}>
      <Dock />
    </IntlProvider>,
    { onCaughtError: createRootCaughtErrorHandler(() => ({ captureError })) },
  );
  const open = await page.findByRole("button", {
    name: messages.inspector.showPane,
  });
  expect(page.queryByRole("alert")).toBeNull();
  fireEvent.click(open);
  expect(page.getByRole("alert").textContent).toContain(common.partLoadFailed);
  fireEvent.click(
    page.getByRole("button", { name: messages.inspector.hidePane }),
  );
  expect(page.queryByRole("alert")).toBeNull();
  fireEvent.click(
    page.getByRole("button", { name: messages.inspector.showPane }),
  );
  fireEvent.click(page.getByRole("button", { name: common.retry }));
  await page.findByText(common.done);
  expect(load).toHaveBeenCalledTimes(2);
  expect(captureError).toHaveBeenCalledTimes(1);
});

test("closing the notice restores focus and the same opener loads the dialog afresh", async () => {
  const { useState } = await import("react");
  const { controlledDialog, FrameNoticeTarget } =
    await import("./frame-dialog");
  const load = mock(async () => ({
    default: ({
      open,
    }: {
      open: boolean;
      onOpenChange: (open: boolean) => void;
    }) => (open ? <div>{common.done}</div> : null),
  }));
  load.mockRejectedValueOnce(failed());
  const Dialog = frameDialog(load, controlledDialog("workspaces.partSearch"));
  const Page = () => {
    const [open, setOpen] = useState<boolean | null>(null);
    const [slot, setSlot] = useState<HTMLDivElement | null>(null);
    return (
      <FrameNoticeTarget value={slot}>
        <header>
          <button type="button" onClick={() => setOpen(true)}>
            {workspaces.partSearch}
          </button>
          <div ref={setSlot} />
        </header>
        <textarea dir="ltr" aria-label="Draft" defaultValue="Edited draft" />
        {open !== null && <Dialog open={open} onOpenChange={setOpen} />}
      </FrameNoticeTarget>
    );
  };
  const page = render(
    <IntlProvider locale="en" messages={messages}>
      <Page />
    </IntlProvider>,
    { onCaughtError: () => undefined },
  );
  const opener = page.getByRole("button");
  opener.focus();
  fireEvent.click(opener);
  const close = await page.findByRole("button", { name: common.close });
  expect(page.getByRole("banner").contains(close)).toBe(true);
  close.focus();
  fireEvent.click(close);
  await waitFor(() => expect(document.activeElement === opener).toBe(true));
  expect(page.queryByRole("alert")).toBeNull();
  expect(load).toHaveBeenCalledTimes(1);
  fireEvent.click(opener);
  await page.findByText(common.done);
  expect(page.getByDisplayValue("Edited draft")).toBeTruthy();
  expect(load).toHaveBeenCalledTimes(2);
});

test("dismissing a failed deletion leaves the next question and never confirms either", async () => {
  const { pendingDeletion } = await import("./pending-dialogs");
  const { useEntityDeletionStore } =
    await import("@/lib/workspaces/entity-deletion-store");
  const { ask, clear } = useEntityDeletionStore.getState();
  try {
    ask({ workspaceId: "example", entityIds: ["one"], name: "First" });
    ask({ workspaceId: "example", entityIds: ["two"], name: "Second" });
    pendingDeletion()?.close();
    const remaining = useEntityDeletionStore.getState().requests;
    expect(remaining.map(({ name, status }) => [name, status])).toEqual([
      ["Second", "open"],
    ]);
  } finally {
    clear();
  }
});

test("dismissing an unloaded form ends just the request, without creating or changing text", async () => {
  const { pendingMatter, pendingTimeEntry } = await import("./pending-dialogs");
  const { useCreateMatterStore } =
    await import("@/lib/workspaces/create-matter-store");
  const { useQuickEntryStore } =
    await import("@/lib/workspaces/quick-entry-store");
  const created = mock(() => undefined);
  const opener = document.createElement("button");
  const Dialog = frameDialog(async () => {
    throw new TypeError("Failed to fetch dynamically imported module");
  }, pendingMatter);
  const Page = () => {
    const open = useCreateMatterStore(
      (state) => state.dialog.status === "open",
    );
    return (
      <>
        <textarea dir="ltr" aria-label="Draft" />
        {open && <Dialog />}
      </>
    );
  };
  const page = render(
    <IntlProvider locale="en" messages={messages}>
      <Page />
    </IntlProvider>,
    { onCaughtError: () => undefined },
  );
  const editor = page.getByRole("textbox");
  fireEvent.input(editor, { target: { value: "Draft in the page" } });
  act(() =>
    useCreateMatterStore.getState().openDialog({ opener, onCreated: created }),
  );
  fireEvent.click(await page.findByRole("button", { name: common.close }));
  expect(useCreateMatterStore.getState().dialog.status).toBe("closed");
  expect(created).not.toHaveBeenCalled();
  useQuickEntryStore
    .getState()
    .openDialog({ userId: "user", organizationId: "org", opener });
  expect(pendingTimeEntry().partLabel).toBe("common.logTime");
  pendingTimeEntry().close();
  expect(useQuickEntryStore.getState().dialog.status).toBe("closed");
  expect(page.getByDisplayValue("Draft in the page") === editor).toBe(true);
});

for (const { kind } of [{ kind: "part" }, { kind: "dialog" }] as const) {
  test(`a loaded frame ${kind} restores its field on the first render after remount`, async () => {
    const load = mock(async () => ({
      default: ({ label }: { label: string }) => (
        <textarea dir="ltr" autoFocus aria-label={label} />
      ),
    }));
    const Form =
      kind === "part"
        ? framePart(load, "inline")
        : frameDialog(load, () => ({ close: () => undefined }));
    const first = render(<Form label="First" />);
    await first.findByLabelText("First");
    first.unmount();
    const next = render(<Form label="Next" />);
    expect(document.activeElement === next.getByLabelText("Next")).toBe(true);
    expect(load).toHaveBeenCalledTimes(1);
  });
}

const { CatchBoundary } = await import("@tanstack/react-router");
const { LazyPart } = await import("./lazy-part");
const { frameDialog } = await import("./frame-dialog");

for (const { owner } of [
  { owner: "LazyPart" },
  { owner: "framePart" },
  { owner: "frameDialog" },
] as const) {
  for (const { phase } of [
    { phase: "import" },
    { phase: "render" },
    { phase: "update" },
  ] as const) {
    test(`${owner} sends a failure during ${phase} to its owner exactly once`, async () => {
      // Identical error in each case: its source decides which boundary owns it.
      const error = failed();
      const load = mock(async () => ({
        default: ({ crash }: { crash: boolean }) => {
          if (crash) {
            throw error;
          }
          return <span>{common.done}</span>;
        },
      }));
      if (phase === "import") {
        load.mockRejectedValueOnce(error);
      }
      const Form = {
        frameDialog: frameDialog(load, () => ({ close: () => undefined })),
        framePart: framePart(load, "inline"),
        LazyPart: (props: { crash: boolean }) => (
          <LazyPart
            load={load}
            props={props}
            failure={(retry) => (
              <button type="button" onClick={retry}>
                {common.retry}
              </button>
            )}
          />
        ),
      }[owner];
      const captureError = mock(() => undefined);
      const caught = mock((_reason: unknown) => undefined);
      const tree = (crash: boolean) => (
        <IntlProvider locale="en" messages={messages}>
          <textarea dir="ltr" aria-label="Draft" />
          <CatchBoundary
            getResetKey={() => 0}
            onCatch={caught}
            errorComponent={() => <span>{common.cancel}</span>}
          >
            <Form crash={crash} />
          </CatchBoundary>
        </IntlProvider>
      );
      const page = render(tree(phase === "render"), {
        onCaughtError: createRootCaughtErrorHandler(() => ({ captureError })),
      });
      const editor = page.getByRole("textbox");
      fireEvent.input(editor, { target: { value: "Edited draft" } });
      if (phase === "import") {
        fireEvent.click(
          await page.findByRole("button", { name: common.retry }),
        );
        await page.findByText(common.done);
        expect(load).toHaveBeenCalledTimes(2);
        expect(caught).not.toHaveBeenCalled();
      } else {
        if (phase === "update") {
          await page.findByText(common.done);
          page.rerender(tree(true));
        }
        await page.findByText(common.cancel);
        expect(caught).toHaveBeenCalledTimes(1);
        expect(caught.mock.calls[0]?.[0]).toBe(error);
        expect(page.queryByRole("button", { name: common.retry })).toBeNull();
      }
      await waitFor(() => expect(captureError).toHaveBeenCalledTimes(1));
      expect(page.getByDisplayValue("Edited draft")).toBe(editor);
    });
  }
}
