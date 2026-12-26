import { TaggedError } from "better-result";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";

import { sessionFetch } from "@/lib/account/session-fetch";
import { apiUrl } from "@/lib/api-url";
import { APIError } from "@/lib/errors/api";

const PRINT_IFRAME_CLEANUP_MS = 5 * 60 * 1000;
const PRINT_LOAD_TIMEOUT_MS = 30_000;

class PrintFrameError extends TaggedError("PrintFrameError")<{
  message: string;
}> {}

/** Settles once the print dialog was asked for, or could not be. */
export const printPdfBuffer = async (buffer: ArrayBuffer): Promise<void> => {
  const url = URL.createObjectURL(new Blob([buffer], { type: PDF_MIME_TYPE }));
  const frame = document.createElement("iframe");
  frame.style.display = "none";
  frame.src = url;

  const cleanup = () => {
    clearTimeout(cleanupTimer);
    URL.revokeObjectURL(url);
    frame.remove();
  };
  const cleanupTimer = setTimeout(cleanup, PRINT_IFRAME_CLEANUP_MS);

  const loaded = Promise.withResolvers<undefined>();
  const fail = () =>
    loaded.reject(
      new PrintFrameError({ message: "The printable PDF did not load" }),
    );
  // A browser that saves the file instead of showing it never loads the frame.
  const loadTimer = setTimeout(fail, PRINT_LOAD_TIMEOUT_MS);
  frame.addEventListener("load", () => loaded.resolve(undefined), {
    once: true,
  });
  frame.addEventListener("error", fail, { once: true });
  document.body.append(frame);

  try {
    await loaded.promise;
    const { contentWindow } = frame;
    if (!contentWindow) {
      throw new PrintFrameError({ message: "The printable PDF has no window" });
    }
    contentWindow.addEventListener("afterprint", cleanup, { once: true });
    contentWindow.print();
  } catch (error: unknown) {
    cleanup();
    throw error;
  } finally {
    clearTimeout(loadTimer);
  }
};

export const fetchPrintPdf = async ({
  workspaceId,
  fieldId,
  signal,
}: {
  workspaceId: string;
  fieldId: string;
  signal?: AbortSignal | undefined;
}) => {
  const response = await sessionFetch(
    apiUrl(`/files/${workspaceId}/print-pdf/${fieldId}`),
    { signal, timeoutMs: 30_000 },
  );

  if (!response.ok) {
    throw new APIError({
      status: response.status,
      message: "Failed to prepare printable PDF",
    });
  }

  return await response.arrayBuffer();
};
