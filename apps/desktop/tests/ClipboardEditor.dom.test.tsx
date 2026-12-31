import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost/" });

const { act, cleanup, fireEvent, render } =
  await import("@testing-library/react");
const { emit } = await import("@tauri-apps/api/event");
const { clearMocks, mockIPC } = await import("@tauri-apps/api/mocks");
const { default: ClipboardEditorWindow } =
  await import("../src/clipboard/ClipboardEditor");
const { CLIPBOARD_HISTORY_CHANGED_EVENT } =
  await import("../src/clipboard/clipboard-types");
const { DesktopIntlProvider, defaultMessages } = await import("../src/i18n");

afterEach(() => {
  cleanup();
  clearMocks();
});

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

const CLIP_GONE = "clipboard item no longer exists";

const CONTEXT = {
  groupLimit: 24,
  groups: [],
  item: {
    copiedAt: "2026-09-04T07:00:00.000Z",
    groupId: null,
    groupedAt: null,
    id: "clip-1",
    name: "Lease clause",
    plainText: "The tenant shall keep the premises in good repair.",
    sourceApp: null,
    type: "text",
  },
  sourceAppVisual: null,
};

type NativeRead = { type: "open" } | { message: string; type: "failed" };

/** Renders the editor over a native side whose reads follow `native.read`. */
const renderEditor = async (
  native: { read: NativeRead; picture?: boolean },
  reactStrictMode = false,
) => {
  const reports: unknown[] = [];
  mockIPC(
    async (command, payload) => {
      if (command === "clipboard_get_editor_context") {
        if (native.read.type === "failed") {
          // oxlint-disable-next-line prefer-promise-reject-errors -- a native command rejects with a plain string
          await Promise.reject(native.read.message);
        }
        if (native.picture) {
          return {
            ...CONTEXT,
            item: {
              ...CONTEXT.item,
              type: "image",
              width: 800,
              height: 450,
              byteSize: 1234,
            },
          };
        }
        return CONTEXT;
      }
      if (
        command === "clipboard_get_image" ||
        command === "clipboard_get_image_preview"
      ) {
        return await new Promise(() => {});
      }
      if (command === "desktop_report_error") {
        reports.push(payload);
      }
      return null;
    },
    { shouldMockEvents: true },
  );
  const view = render(
    <DesktopIntlProvider language="en" messages={defaultMessages}>
      <ClipboardEditorWindow />
    </DesktopIntlProvider>,
    { reactStrictMode },
  );
  await act(async () => {
    await Promise.resolve();
  });
  return { ...view, reports };
};

test("opening from a focused launcher button gives the clip text the keyboard", async () => {
  const launcher = render(<button type="button">Open clip</button>);
  const button = launcher.getByRole("button");
  button.focus();
  expect(document.activeElement === button).toBe(true);

  const view = await renderEditor({ read: { type: "open" } });
  const body = await view.findByRole("textbox", {
    name: defaultMessages.clipboard.clipText,
  });
  expect(document.activeElement === body).toBe(true);
});

test("reattaching the clip body leaves the caret in the chosen name field", async () => {
  // Choose Name between the first focus and Strict Mode replaying the ref.
  const visits: string[] = [];
  const chooseName = ({ target }: FocusEvent) => {
    if (!(target instanceof HTMLElement)) {
      return;
    }
    if (Object.hasOwn(target.dataset, "clipboardEditorName")) {
      visits.push("name");
    } else if (target.getAttribute("contenteditable") === "true") {
      visits.push("body");
      if (visits.length === 1) {
        document
          .querySelector<HTMLInputElement>("[data-clipboard-editor-name]")
          ?.focus();
      }
    }
  };
  document.addEventListener("focusin", chooseName);
  try {
    const view = await renderEditor({ read: { type: "open" } }, true);
    const name = await view.findByDisplayValue(CONTEXT.item.name);
    expect(visits).toEqual(["body", "name"]);
    expect(document.activeElement === name).toBe(true);
  } finally {
    document.removeEventListener("focusin", chooseName);
  }
});

const loadError = defaultMessages.clipboard.errorReadHistory;

test.each([
  { message: CLIP_GONE, reported: 0 },
  { message: "clipboard state lock is poisoned", reported: 1 },
])(
  "a reload that fails with $message keeps the open draft",
  async ({ message, reported }) => {
    const native: { read: NativeRead } = { read: { type: "open" } };
    const { findByDisplayValue, queryByText, reports } =
      await renderEditor(native);
    fireEvent.change(await findByDisplayValue(CONTEXT.item.name), {
      target: { value: "Draft name" },
    });

    native.read = { message, type: "failed" };
    await act(async () => {
      await emit(CLIPBOARD_HISTORY_CHANGED_EVENT);
    });

    await findByDisplayValue("Draft name");
    expect(queryByText(loadError)).toBeNull();
    expect(reports).toHaveLength(reported);
  },
);

test("the error screen still answers a clip that cannot be read when it opens", async () => {
  const { findByText } = await renderEditor({
    read: { message: "clipboard read failed", type: "failed" },
  });

  await findByText(loadError);
});

test("the loading picture names the ink choices and starts with red selected", async () => {
  const view = await renderEditor({ read: { type: "open" }, picture: true });
  const labels = defaultMessages.clipboard;
  const palette = await view.findByRole("group", { name: labels.markupColor });
  expect(palette.matches(":disabled")).toBe(true);
  for (const name of [
    labels.markupRed,
    labels.markupBlue,
    labels.markupYellow,
    labels.markupBlack,
    labels.markupWhite,
    labels.customColor,
  ]) {
    const button = await view.findByRole("button", { name });
    expect(palette.contains(button)).toBe(true);
    expect(button.getAttribute("aria-pressed")).toBe(
      String(name === labels.markupRed),
    );
  }
});
