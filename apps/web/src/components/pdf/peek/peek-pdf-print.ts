import { Result, TaggedError } from "better-result";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";

import { sessionFetch } from "@/lib/account/session-fetch";
import { apiUrl } from "@/lib/api-url";
import { APIError } from "@/lib/errors/api";

const PRINT_IFRAME_CLEANUP_MS = 5 * 60 * 1000;
const PRINT_LOAD_TIMEOUT_MS = 30_000;

class PrintFrameError extends TaggedError("PrintFrameError")<{
  message: string;
  cause?: unknown;
}> {}

/** Settles once the print dialog was asked for, or could not be. */
export const printPdfBuffer = async (buffer: ArrayBuffer): Promise<void> => {
  const url = URL.createObjectURL(new Blob([buffer], { type: PDF_MIME_TYPE }));
  const frame = document.createElement("iframe");
  frame.style.display = "none";
  frame.src = url;

  const cleanup = () => {
    clearTimeout(cleanupTimer);
    clearTimeout(loadTimer);
    URL.revokeObjectURL(url);
    frame.remove();
  };
  const cleanupTimer = setTimeout(cleanup, PRINT_IFRAME_CLEANUP_MS);

  const asked = Promise.withResolvers<undefined>();
  const fail = (message: string, cause?: unknown) => {
    cleanup();
    asked.reject(new PrintFrameError({ message, cause }));
  };
  const failLoading = () => fail("The printable PDF did not load");
  // A browser that saves the file instead of showing it never loads the frame.
  const loadTimer = setTimeout(failLoading, PRINT_LOAD_TIMEOUT_MS);
  frame.addEventListener("error", failLoading, { once: true });
  frame.addEventListener(
    "load",
    () => {
      clearTimeout(loadTimer);
      const { contentWindow } = frame;
      if (!contentWindow) {
        fail("The printable PDF has no window");
        return;
      }
      contentWindow.addEventListener("afterprint", cleanup, { once: true });
      const printed = Result.try({
        try: () => contentWindow.print(),
        catch: (cause) => cause,
      });
      if (printed.isErr()) {
        fail("The browser refused to print", printed.error);
        return;
      }
      asked.resolve(undefined);
    },
    { once: true },
  );
  document.body.append(frame);
  await asked.promise;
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
