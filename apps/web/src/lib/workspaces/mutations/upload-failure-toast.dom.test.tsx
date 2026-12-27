import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

const flushMicrotasks = async (turns = 4) => {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
};

GlobalRegistrator.register();
const { act } = await import("react");
const { cleanup, fireEvent, render } = await import("@testing-library/react");
const { ToastProvider, stellaToast } = await import("@stll/ui/toast");
const { toAPIError } = await import("@/lib/errors/api");
const { ACTION_ADMISSION_CODES, ACTION_ADMISSION_REFUSALS } =
  await import("@stll/api-contract/action-admission");
const { PAGE_MEMBER_CHANGED_CODE } =
  await import("@stll/api-contract/page-member");
const { ACTION_FAILURE_EVENT } =
  await import("@/lib/analytics/recoverable-error-event");
const messages = (await import("@/i18n/langs/en.json")).default;
const { showUploadFailureToast } = await import("./upload-failure-toast");

afterEach(async () => {
  await act(async () => stellaToast.dismiss());
  cleanup();
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

test("permanent rejections show each safe reason without a Retry action", async () => {
  const view = render(<ToastProvider closeLabel="Close notification" />);
  let toastId = "";
  const failures = [
    ["contract.exe", 415],
    ["archive.zip", 413],
    ["duplicate.pdf", 409],
    ["private.pdf", 403],
    ["sealed.pdf", 403],
  ].map(([name, status]) => ({
    file: new File(["x"], String(name)),
    error: toAPIError({
      status: Number(status),
      value: { message: `Private server detail for ${String(name)}` },
    }),
    disposition: "permanent" as const,
  }));

  await act(async () => {
    toastId = stellaToast.loading("Uploading");
    showUploadFailureToast({
      toastId,
      title: "Upload failed",
      type: "error",
      failures,
      labels: {
        reasonFallback: "Upload failed",
        additionalFailures: (count) => `and ${String(count)} more`,
        retryFailed: (count) => `Retry ${String(count)} files`,
      },
      onRetry: () => {
        throw new Error("permanent files must not be retried");
      },
    });
    await flushMicrotasks();
  });

  expect(view.getByText("contract.exe").parentElement?.textContent).toContain(
    "request failed",
  );
  expect(view.getByText("archive.zip").parentElement?.textContent).toContain(
    "too large",
  );
  expect(view.queryByText("private.pdf")).toBeNull();
  expect(view.queryByRole("button", { name: /Retry/u })).toBeNull();
  expect(view.queryByText(/Private server detail/u)).toBeNull();

  await act(async () => {
    fireEvent.click(view.getByText("and 2 more"));
  });
  expect(view.getByText("private.pdf").parentElement?.textContent).toContain(
    "permission",
  );
  expect(view.getByText("sealed.pdf")).toBeDefined();
});

test("a mixed upload batch explains an empty file without presigning or retrying it", async () => {
  const { UploadQueue } = await import("@/lib/upload-queue");
  const { UploadFileSizeError } =
    await import("@/lib/files/upload-file-validation");
  const { hashActiveUploadFile } = await import("@/lib/files/active-uploads");
  const presignedNames: string[] = [];
  const queue = new UploadQueue(async (file) => {
    await hashActiveUploadFile(file);
    presignedNames.push(file.name);
    if (file.name === "wrong.pdf") {
      throw toAPIError({
        status: 422,
        value: {
          code: "file_security_rejected",
          message: "File rejected by security check",
        },
      });
    }
    return file.name;
  });
  const finished = new Promise<void>((resolve) => {
    queue.on("done", () => resolve());
  });
  queue.enqueue([
    new File([], "empty.pdf", { type: "application/pdf" }),
    new File(["wrong content"], "wrong.pdf", { type: "application/pdf" }),
    new File(["content"], "accepted.pdf", { type: "application/pdf" }),
  ]);
  await finished;

  expect(presignedNames.toSorted()).toEqual(["accepted.pdf", "wrong.pdf"]);
  expect(queue.getProgress()).toEqual({ completed: 1, failed: 2, total: 3 });
  expect(
    queue.getFailedFiles().some(({ error }) => UploadFileSizeError.is(error)),
  ).toBe(true);
  expect(
    queue
      .getFailedFiles()
      .every(({ disposition }) => disposition === "permanent"),
  ).toBe(true);

  const view = render(<ToastProvider closeLabel="Close notification" />);
  await act(async () => {
    showUploadFailureToast({
      toastId: stellaToast.loading("Uploading"),
      title: "Some uploads failed",
      type: "warning",
      failures: queue.getFailedFiles(),
      labels: {
        reasonFallback: "Upload failed",
        additionalFailures: (count) => `and ${String(count)} more`,
        retryFailed: (count) => `Retry ${String(count)} files`,
      },
      onRetry: () => queue.retryFailed(),
    });
    await flushMicrotasks();
  });

  expect(view.getByText("empty.pdf").parentElement?.textContent).toContain(
    messages.workspaces.files.emptyFile,
  );
  expect(view.getByText("wrong.pdf").parentElement?.textContent).toContain(
    messages.errors.apiCodes.fileSecurityRejected,
  );
  expect(view.queryByRole("button", { name: /Retry/u })).toBeNull();
  queue.retryFailed();
  expect(presignedNames.toSorted()).toEqual(["accepted.pdf", "wrong.pdf"]);
});

test("a batch refused only by action admission keeps the refusal notice", async () => {
  const view = render(<ToastProvider closeLabel="Close notification" />);
  const code = ACTION_ADMISSION_CODES.periodExhausted;
  const failures = ["first.pdf", "second.pdf"].map((name) => ({
    file: new File(["x"], name),
    error: toAPIError({
      status: ACTION_ADMISSION_REFUSALS[code].status,
      value: { code, message: "Internal details" },
    }),
    disposition: "permanent" as const,
  }));

  await act(async () => {
    showUploadFailureToast({
      toastId: stellaToast.loading("Uploading"),
      title: "Upload failed",
      type: "error",
      failures,
      labels: {
        reasonFallback: "Upload failed",
        additionalFailures: (count) => `and ${String(count)} more`,
        retryFailed: (count) => `Retry ${String(count)} files`,
      },
      onRetry: () => {
        throw new Error("refused files must not be retried");
      },
    });
    await flushMicrotasks();
  });

  const refusalMessages = Object.values(messages.errors.actionAdmission);
  expect(
    refusalMessages.some((message) => view.queryByText(message) !== null),
  ).toBe(true);
  expect(view.queryByText("first.pdf")).toBeNull();
  expect(view.queryByText(/Internal details/u)).toBeNull();
});

test("same-named files from different folders each keep their own row", async () => {
  const view = render(<ToastProvider closeLabel="Close notification" />);
  const failures = [415, 413].map((status) => ({
    file: new File(["x"], "contract.pdf"),
    error: toAPIError({ status, value: { message: "Private detail" } }),
    disposition: "permanent" as const,
  }));

  await act(async () => {
    showUploadFailureToast({
      toastId: stellaToast.loading("Uploading"),
      title: "Upload failed",
      type: "error",
      failures,
      labels: {
        reasonFallback: "Upload failed",
        additionalFailures: (count) => `and ${String(count)} more`,
        retryFailed: (count) => `Retry ${String(count)} files`,
      },
      onRetry: () => undefined,
    });
    await flushMicrotasks();
  });

  const rows = view.getAllByText("contract.pdf");
  expect(rows).toHaveLength(2);
  expect(rows[0]?.parentElement?.textContent).toContain("request failed");
  expect(rows[1]?.parentElement?.textContent).toContain("too large");
});

test("Retry runs once and leaves the toast open for the retried upload to report into", async () => {
  const view = render(<ToastProvider closeLabel="Close notification" />);
  let toastId = "";
  let retries = 0;
  const failures = [
    {
      file: new File(["x"], "contract.pdf"),
      error: toAPIError({ status: 503, value: { message: "Unavailable" } }),
      disposition: "retryable" as const,
    },
  ];
  await act(async () => {
    toastId = stellaToast.loading("Uploading");
    showUploadFailureToast({
      toastId,
      title: "Upload failed",
      type: "warning",
      failures,
      labels: {
        reasonFallback: "Upload failed",
        additionalFailures: (count) => `and ${String(count)} more`,
        retryFailed: (count) => `Retry ${String(count)} files`,
      },
      onRetry: () => {
        retries += 1;
      },
    });
    await flushMicrotasks();
  });

  const retry = view.getByRole("button", { name: "Retry 1 files" });
  await act(async () => {
    fireEvent.click(retry);
    fireEvent.click(retry);
    await flushMicrotasks();
  });
  expect(retries).toBe(1);

  await act(async () => {
    stellaToast.update(toastId, {
      type: "success",
      title: "Uploaded",
      description: undefined,
      action: undefined,
    });
    await flushMicrotasks();
  });
  expect(view.getByText("Uploaded")).toBeDefined();
});

test("a file refused for its page keeps its retry and leaves the reason to the page's notice", async () => {
  const view = render(<ToastProvider closeLabel="Close notification" />);
  const areas: unknown[] = [];
  const noteArea = (event: Event) => {
    areas.push(event instanceof CustomEvent ? event.detail : null);
  };
  window.addEventListener(ACTION_FAILURE_EVENT, noteArea);
  let retried = 0;
  try {
    await act(async () => {
      showUploadFailureToast({
        toastId: stellaToast.loading("Uploading"),
        title: "Upload failed",
        type: "error",
        failures: [
          {
            file: new File(["x"], "brief.docx"),
            error: toAPIError({
              status: 412,
              value: { code: PAGE_MEMBER_CHANGED_CODE, message: "Refused" },
            }),
            disposition: "retryable",
          },
        ],
        labels: {
          reasonFallback: "Not stored",
          additionalFailures: (count) => `and ${String(count)} more`,
          retryFailed: (count) => `Retry ${String(count)} file`,
        },
        onRetry: () => {
          retried += 1;
        },
      });
      await flushMicrotasks();
    });
  } finally {
    window.removeEventListener(ACTION_FAILURE_EVENT, noteArea);
  }

  expect(view.getByText("brief.docx").parentElement?.textContent).toBe(
    "brief.docx: Not stored",
  );
  // Nothing failed here: the page's own notice says why.
  expect(areas).toEqual([]);
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: "Retry 1 file" }));
  });
  expect(retried).toBe(1);
});
