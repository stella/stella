import { Result } from "better-result";

import { getAnalytics } from "@/lib/analytics/provider";
import { detached } from "@/lib/detached";

type DocxEditorChunkLoaders = {
  loadEditorHost: () => Promise<unknown>;
  loadAiOverlay: () => Promise<unknown>;
  onError?: ((error: unknown) => void) | undefined;
};

const reportPreloadError = (error: unknown) => {
  getAnalytics().captureError(error, {
    fingerprintKey: "docx-editor.preload:failure",
    scope: {
      type: "handler",
      handlerId: "docx-editor.preload",
    },
  });
};

const defaultLoaders: DocxEditorChunkLoaders = {
  loadEditorHost: async () =>
    await import("@/components/docx/docx-editor-host-instance"),
  loadAiOverlay: async () =>
    await import("@/components/ai-suggestions/file-viewer-with-ai.impl"),
  onError: reportPreloadError,
};

/**
 * Creates a one-shot chunk preloader for the DOCX editor graph (Folio,
 * ProseMirror, Yjs, and the AI overlay host). Resets on failure and reports
 * the error through the shared capture owner so a later open can retry
 * without hiding persistent preload failures from telemetry.
 */
export const createDocxEditorPreloader = (
  loaders: DocxEditorChunkLoaders = defaultLoaders,
) => {
  let inflight: Promise<void> | null = null;
  const onError = loaders.onError ?? reportPreloadError;
  return async (): Promise<void> => {
    if (inflight === null) {
      inflight = (async () => {
        const loaded = await Result.tryPromise({
          try: async () => {
            await Promise.all([
              loaders.loadEditorHost(),
              loaders.loadAiOverlay(),
            ]);
          },
          catch: (cause) => cause,
        });
        if (loaded.isErr()) {
          inflight = null;
          onError(loaded.error);
        }
      })();
    }
    await inflight;
  };
};

const loadDocxEditorChunks = createDocxEditorPreloader();

/**
 * Pre-warms the lazy DOCX editor host and AI overlay chunks so opening a DOCX
 * overlaps JS download and parse with the presigned-URL and bytes fetch
 * instead of waiting for `DocxEditorSlot` to mount.
 */
export const preloadDocxEditor = (): void => {
  detached(loadDocxEditorChunks(), "docx-editor.preload");
};
