import { Result } from "better-result";

import { detached } from "@/lib/detached";

type DocxEditorChunkLoaders = {
  loadEditorHost: () => Promise<unknown>;
  loadAiOverlay: () => Promise<unknown>;
};

const defaultLoaders: DocxEditorChunkLoaders = {
  loadEditorHost: async () =>
    await import("@/components/docx/docx-editor-host-instance"),
  loadAiOverlay: async () =>
    await import("@/components/ai-suggestions/file-viewer-with-ai.impl"),
};

/**
 * Creates a one-shot chunk preloader for the DOCX editor graph (Folio,
 * ProseMirror, Yjs, and the AI overlay host). Resets on failure so a later
 * open can retry after a transient network glitch.
 */
export const createDocxEditorPreloader = (
  loaders: DocxEditorChunkLoaders = defaultLoaders,
) => {
  let inflight: Promise<void> | null = null;
  return async (): Promise<void> => {
    if (inflight === null) {
      inflight = (async () => {
        const loaded = await Result.tryPromise(async () => {
          await Promise.all([
            loaders.loadEditorHost(),
            loaders.loadAiOverlay(),
          ]);
        });
        if (loaded.isErr()) {
          inflight = null;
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
