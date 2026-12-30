import { createWindowReadCache } from "@/api/lib/files/window-read-cache";
import { LIMITS } from "@/api/lib/limits";

export const docxWindowTextCache = createWindowReadCache<string>({
  maxBytes: LIMITS.mcpWindowTextCacheMaxBytes,
  sizeOf: (text) => text.length * 2,
});

/** An earlier version's text, with what is said of pages it leaves out. */
export const earlierVersionTextCache = createWindowReadCache<{
  text: string;
  missingText: string | null;
}>({
  maxBytes: LIMITS.mcpWindowTextCacheMaxBytes,
  sizeOf: ({ missingText, text }) =>
    (text.length + (missingText?.length ?? 0)) * 2,
});

export const extractedWindowTextCache = createWindowReadCache<string>({
  maxBytes: LIMITS.mcpWindowTextCacheMaxBytes,
  sizeOf: (text) => text.length * 2,
});
