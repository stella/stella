import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, mock, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type {
  ContentPreview,
  EditReply,
  EditRequest,
} from "@/lib/pdf/page-editor/content-edit";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
afterAll(async () => await unregisterDomEnvironment());
const { act, renderHook, cleanup } = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { usePDFContentSession } = await import("./use-pdf-content-session");
const en = (await import("@/i18n/langs/en.json")).default;

const preview = (page: number): ContentPreview => ({
  page,
  count: 2,
  width: 1,
  height: 1,
  lines: [],
  images: [],
});

test("only the applied revision can be saved and closing cancels pending edits", () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "Worker");
  const requests: EditRequest[] = [];
  const terminate = mock(() => {});
  class SessionWorker extends EventTarget {
    postMessage(request: EditRequest) {
      requests.push(request);
    }
    terminate = terminate;
  }
  const worker = new SessionWorker();
  const respond = (data: EditReply) =>
    act(() => {
      worker.dispatchEvent(new MessageEvent("message", { data }));
    });
  Object.defineProperty(globalThis, "Worker", {
    configurable: true,
    value: function value() {
      return worker;
    },
  });
  try {
    const signed = Uint8Array.of(0);
    const bytes = Uint8Array.of(1);
    const edited = Uint8Array.of(2);
    const save = mock((_bytes: Uint8Array) => {});
    const { result, unmount } = renderHook(
      () =>
        usePDFContentSession({
          bytes: signed,
          onCommit: save,
        }),
      {
        wrapper: ({ children }) => (
          <IntlProvider messages={en} locale="en" timeZone="UTC">
            {children}
          </IntlProvider>
        ),
      },
    );
    expect(requests).toHaveLength(0);
    const inspected = mock((_preview: ContentPreview) => {});
    act(() => {
      result.current.inspect(2, inspected);
    });
    expect(requests.at(-1)?.page).toBe(2);
    respond({ type: "signed" });
    act(() => result.current.dismissSignature());
    expect(result.current.bytes).toBe(signed);
    expect(requests).toHaveLength(1);
    expect(inspected).not.toHaveBeenCalled();
    act(() => result.current.inspect(2, inspected));
    respond({ type: "signed" });
    const prompt = result.current.inspection;
    if (prompt.type !== "signed") {
      throw new Error("Expected signature confirmation");
    }
    act(() => prompt.confirm());
    expect(requests.at(-1)?.command.type).toBe("unsignedCopy");
    respond({ type: "prepared", bytes, preview: preview(2) });
    expect(inspected).toHaveBeenCalledTimes(1);
    expect(result.current.canUndo).toBe(false);
    expect(result.current.dirty).toBe(false);
    expect(save).not.toHaveBeenCalled();
    act(() => {
      result.current.run({
        type: "read",
        angle: 0,
        bounds: [1, 2, 3, 4],
        expected: "Rent",
      });
    });
    const run = {
      text: "Rent",
      font: "Helvetica",
      size: 12,
      bold: false,
      italic: false,
    };
    respond({ type: "line", angle: 0, bounds: [1, 2, 3, 4], run });
    expect(result.current.dirty).toBe(false);
    act(() => {
      result.current.updateDraft({
        angle: 0,
        bounds: [1, 2, 3, 4],
        original: run,
        style: run,
        text: "Fee",
      });
    });
    expect(result.current.dirty).toBe(true);
    act(() => {
      result.current.run({
        type: "replace",
        bounds: [1, 2, 3, 4],
        original: run,
        style: run,
        text: "Fee",
      });
    });
    expect(save).not.toHaveBeenCalled();
    respond({ type: "changed", bytes: edited, preview: preview(2) });
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith(edited);
    expect(result.current.draft).toBeNull();
    act(() => {
      result.current.step("undo");
    });
    expect(requests.at(-1)?.bytes).toBe(bytes);
    respond({ type: "ready", preview: preview(2) });
    expect(result.current.dirty).toBe(false);
    act(() => {
      result.current.step("redo");
    });
    expect(requests.at(-1)?.bytes).toBe(edited);
    respond({ type: "ready", preview: preview(2) });
    act(() => {
      result.current.step("undo");
    });
    respond({ type: "ready", preview: preview(2) });
    expect(result.current.dirty).toBe(false);
    act(() => {
      result.current.run({
        type: "shape",
        kind: "arrow",
        points: [1, 2, 3, 4],
      });
    });
    expect(result.current.dirty).toBe(true);
    unmount();
    expect(terminate).toHaveBeenCalledTimes(1);
    respond({ type: "changed", bytes: Uint8Array.of(3), preview: preview(2) });
    expect(save.mock.calls.map(([output]) => output)).toEqual([
      edited,
      bytes,
      edited,
      bytes,
    ]);
  } finally {
    cleanup();
    if (descriptor) {
      Object.defineProperty(globalThis, "Worker", descriptor);
    } else {
      Reflect.deleteProperty(globalThis, "Worker");
    }
  }
});
