import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { registerUnsavedWork } from "@/hooks/unsaved-work-registry";
import englishMessages from "@/i18n/langs/en.json";
import type { DownloadQuestion } from "@/lib/files/word-download";
import { observeDownloads } from "@/testing/browser-download.test-fixtures";

GlobalRegistrator.register({ url: "http://localhost:3000/" });

const { stellaToast, ToastProvider } = await import("@stll/ui/toast");
const { CatchBoundary } = await import("@tanstack/react-router");
const { createRootCaughtErrorHandler } =
  await import("@/lib/analytics/root-caught-error");
const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");

const { WordDownloadHost } = await import("./word-download-host");
const { prepareDownload } = await import("@/lib/files/word-download");
afterEach(cleanup);
afterAll(async () => {
  await unregisterDomEnvironment();
});

test("a missing question chunk leaves unsaved work open, releases the download and allows another attempt", async () => {
  using downloads = observeDownloads();
  const toast = spyOn(stellaToast, "warning").mockReturnValue("inspection");
  const release = registerUnsavedWork();
  try {
    const load = mock(async () => ({
      default: ({ question }: { question: DownloadQuestion }) => (
        <button type="button" onClick={() => question.answer(false)}>
          {englishMessages.common.cancel}
        </button>
      ),
    }));
    load.mockRejectedValueOnce(
      new TypeError("Failed to fetch dynamically imported module"),
    );
    const captureError = mock(() => undefined);
    const frame = render(
      <CatchBoundary getResetKey={() => 0} errorComponent={() => null}>
        <textarea dir="ltr" aria-label="Draft" />
        <WordDownloadHost
          load={load}
          inspect={async () => ({
            status: "checked",
            digest: "one",
            changes: ["header"],
            comments: [],
            hidden: [],
          })}
        />
      </CatchBoundary>,
      { onCaughtError: createRootCaughtErrorHandler(() => ({ captureError })) },
    );
    const editor = frame.getByRole("textbox");
    fireEvent.input(editor, { target: { value: "Unsaved draft" } });
    const download = prepareDownload({ kind: "chat", id: "draft" });
    const bytes = new Blob(["original"]);
    let busy = true;
    const start = async () => {
      let pending: Promise<boolean> | undefined;
      await act(async () => {
        pending = download(bytes, "draft.docx").finally(() => {
          busy = false;
        });
      });
      return { pending };
    };
    const { pending } = await start();
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect({ editor: editor.isConnected, busy }).toEqual({
      editor: true,
      busy: false,
    });
    expect(await pending).toBe(false);
    expect(frame.getByDisplayValue("Unsaved draft")).toBe(editor);
    expect(downloads.clicks).toEqual([]);
    const notice = toast.mock.calls.at(0)?.[1];
    expect(notice?.description).toBe(
      englishMessages.workspaces.files.docxInspectionUnavailable,
    );
    const action = render(
      <button type="button" onClick={notice?.action?.onClick}>
        {englishMessages.common.download}
      </button>,
    );
    fireEvent.click(action.getByText(englishMessages.common.download));
    expect(await downloads.singleBlob("draft.docx").text()).toBe("original");
    const { pending: retry } = await start();
    fireEvent.click(await frame.findByText(englishMessages.common.cancel));
    await act(async () => {
      expect(await retry).toBe(false);
    });
    expect(captureError).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledTimes(2);
    expect(downloads.clicks).toHaveLength(1);
  } finally {
    release();
    toast.mockRestore();
  }
});

test("cancelling the next question leaves no earlier Download action on screen", async () => {
  using downloads = observeDownloads();
  const load = mock(async () => ({
    default: ({ question }: { question: DownloadQuestion }) => (
      <button type="button" onClick={() => question.answer(false)}>
        {englishMessages.common.cancel}
      </button>
    ),
  }));
  load.mockRejectedValueOnce(
    new TypeError("Failed to fetch dynamically imported module"),
  );
  const frame = render(
    <ToastProvider closeLabel="Close notification">
      <WordDownloadHost
        load={load}
        inspect={async () => ({
          status: "checked",
          digest: "one",
          changes: ["header"],
          comments: [],
          hidden: [],
        })}
      />
    </ToastProvider>,
    { onCaughtError: () => undefined },
  );
  const download = prepareDownload({ kind: "chat", id: "draft" });
  const start = async () =>
    await download(new Blob(["original"]), "draft.docx");
  const first = start();
  const old = await frame.findByText(englishMessages.common.download);
  expect(await first).toBe(false);
  const retry = start();
  fireEvent.click(await frame.findByText(englishMessages.common.cancel));
  expect(await retry).toBe(false);
  await waitFor(() => expect(old.isConnected).toBe(false));
  fireEvent.click(old);
  expect(downloads.clicks).toEqual([]);
});
