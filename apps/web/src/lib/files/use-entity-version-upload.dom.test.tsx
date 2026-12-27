import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import messages from "@/i18n/langs/en.json";
import { detached } from "@/lib/detached";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
const originalFetch = globalThis.fetch;
const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { ToastProvider, stellaToast } = await import("@stll/ui/toast");
const { entityVersionsKeys } =
  await import("@/lib/workspaces/queries/entity-versions");
const { hasActiveUpload } = await import("./active-uploads");
const { useEntityVersionUpload } = await import("./use-entity-version-upload");

const TARGET = {
  workspaceId: "00000000-0000-4000-8000-000000000001",
  entityId: "00000000-0000-4000-8000-000000000002",
};
const UPLOAD_PATH = `/v1/uploads/${TARGET.workspaceId}`;
const UPLOAD_ID = "00000000-0000-4000-8000-000000000004";
const FINALIZE_PATH = `${UPLOAD_PATH}/${UPLOAD_ID}/finalize`;
const UPLOADING = messages.common.uploading;
const CANCEL = messages.common.cancel;
const ADD_VERSION = messages.fileDetail.uploadNewVersion;

afterEach(async () => {
  await act(async () => stellaToast.dismiss());
  cleanup();
  globalThis.fetch = originalFetch;
});
afterAll(async () => await unregisterDomEnvironment());

const Surface = () => {
  const { isUploading, upload } = useEntityVersionUpload(TARGET);
  return (
    <button
      disabled={isUploading}
      onClick={() => {
        detached(
          upload(new File(["second version"], "agreement.pdf")),
          "document.upload-version",
        );
      }}
      type="button"
    >
      {ADD_VERSION}
    </button>
  );
};

type AnswerFinalize = (
  signal: AbortSignal | null | undefined,
) => Promise<Response>;

const unanswered: AnswerFinalize = async (signal) =>
  await new Promise<Response>((_resolve, reject) => {
    signal?.addEventListener("abort", () =>
      reject(new DOMException("Aborted", "AbortError")),
    );
  });

const lost: AnswerFinalize = async () => {
  throw new TypeError("Failed to fetch");
};

const start = async (answerFinalize: AnswerFinalize) => {
  const requests: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const { pathname } = new URL(
        input instanceof Request ? input.url : input,
      );
      requests.push(pathname);
      switch (pathname) {
        case `${UPLOAD_PATH}/presign`:
          return Response.json({
            uploadId: UPLOAD_ID,
            url: "https://storage.example.test/agreement",
            headers: {},
          });
        case "/agreement":
          return new Response(null, { status: 200 });
        case FINALIZE_PATH:
          return await answerFinalize(
            init?.signal ?? (input instanceof Request ? input.signal : null),
          );
        default:
          return panic("Unexpected version-upload request", pathname);
      }
    },
    { preconnect: () => undefined },
  );
  const client = new QueryClient();
  const versions = entityVersionsKeys.all(TARGET);
  client.setQueryData(versions, []);
  const surface = (isOpen: boolean) => (
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <ToastProvider closeLabel="Close">
          {isOpen && <Surface />}
        </ToastProvider>
      </IntlProvider>
    </QueryClientProvider>
  );
  const view = render(surface(true));
  await act(async () => {
    fireEvent.click(view.getByText(ADD_VERSION));
  });
  await waitFor(() => expect(requests).toContain(FINALIZE_PATH));
  return {
    cancel: async () => {
      await act(async () => {
        fireEvent.click(view.getByText(CANCEL));
      });
      await waitFor(() => expect(hasActiveUpload()).toBe(false));
    },
    isDisabled: () => isDisabledControl(view.getByText(ADD_VERSION)),
    isStale: () => client.getQueryState(versions)?.isInvalidated,
    requests,
    show: (isOpen: boolean) => view.rerender(surface(isOpen)),
    view,
  };
};

for (const { answerFinalize, state } of [
  { answerFinalize: unanswered, state: "a finalize without an answer" },
  { answerFinalize: lost, state: "the wait after a lost answer" },
]) {
  test(`Cancel ends ${state} and rereads the versions`, async () => {
    const { cancel, isDisabled, isStale, requests, view } =
      await start(answerFinalize);
    expect(view.getByText(UPLOADING)).toBeTruthy();
    await cancel();
    await waitFor(() => expect(isDisabled()).toBe(false));
    expect(isStale()).toBe(true);
    expect(
      view.queryByText(messages.workspaces.files.versionUploadFailed),
    ).toBeNull();
    expect(requests.filter((path) => path === FINALIZE_PATH)).toHaveLength(1);
  });
}

test("closing the surface keeps the upload and its Cancel", async () => {
  const { cancel, isDisabled, show, view } = await start(unanswered);
  show(false);
  expect(view.getByText(UPLOADING)).toBeTruthy();
  expect(hasActiveUpload()).toBe(true);
  show(true);
  expect(isDisabled()).toBe(true);
  await cancel();
});
