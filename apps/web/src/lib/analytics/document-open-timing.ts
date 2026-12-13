import { keyActionDurationBucket } from "@/lib/analytics/key-action-timing";
import { getAnalytics } from "@/lib/analytics/provider";
import type { Analytics, DocumentTimingSurface } from "@/lib/analytics/types";

// An open whose viewer never becomes ready (a closed tab, an unsupported file,
// a tab that was already mounted) leaves its start behind; past this, a later
// ready signal for the same file belongs to another visit.
const DOCUMENT_OPEN_ABANDON_AFTER_MS = 60_000;

type PendingOpen = {
  requestedAt: number;
  surface: DocumentTimingSurface;
};

type DocumentOpenAction = "document-open" | "pdf-open";

/**
 * Pairs the click that opens a file with its viewer becoming ready. The open
 * starts in navigation code and ends inside the editor or PDF page layer,
 * which share only the file's field id; the id stays in memory and never
 * reaches the event.
 */
export const createDocumentOpenTiming = (
  analytics: () => Pick<Analytics, "captureKeyActionTiming">,
  now: () => number = () => performance.now(),
) => {
  const pending = new Map<string, PendingOpen>();
  const finish = (
    fieldId: string,
    surface: DocumentTimingSurface,
    action: DocumentOpenAction,
  ) => {
    const open = pending.get(fieldId);
    if (open?.surface !== surface) {
      return;
    }
    pending.delete(fieldId);
    const elapsedMs = now() - open.requestedAt;
    if (elapsedMs > DOCUMENT_OPEN_ABANDON_AFTER_MS) {
      return;
    }
    const durationBucketMs = keyActionDurationBucket(elapsedMs);
    if (durationBucketMs === undefined) {
      return;
    }
    analytics().captureKeyActionTiming({ action, surface, durationBucketMs });
  };
  return {
    requested: (fieldId: string, surface: DocumentTimingSurface) => {
      const requestedAt = now();
      // Starts no viewer will finish would otherwise accumulate.
      for (const [id, open] of pending) {
        if (requestedAt - open.requestedAt > DOCUMENT_OPEN_ABANDON_AFTER_MS) {
          pending.delete(id);
        }
      }
      pending.set(fieldId, { requestedAt, surface });
    },
    editorReady: (fieldId: string, surface: DocumentTimingSurface) => {
      finish(fieldId, surface, "document-open");
    },
    pdfReady: (fieldId: string, surface: DocumentTimingSurface) => {
      finish(fieldId, surface, "pdf-open");
    },
  };
};

export const documentOpenTiming = createDocumentOpenTiming(getAnalytics);
