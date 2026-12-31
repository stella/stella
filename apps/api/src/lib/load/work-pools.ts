import { LIMITS } from "@/api/lib/limits";

export const WORK_POOLS = [
  "heavy-sidecar",
  "file-scan",
  "pdf-render",
  "document-mask",
  "chat-script",
  "docx-light",
  "docx-heavy",
] as const;
export type WorkPool = (typeof WORK_POOLS)[number];

export type WorkPoolLimits = {
  slots: number;
  bytes: number;
  maxWaiters: number;
  maxWaitMs: number;
  deadlineMs: number;
  memoryCloseAt: number;
  /** Child-process RSS reservation charged against the shared child-worker
   *  budget (`LIMITS.childWorkerRssBudgetBytes`); 0 for in-process pools. */
  childRssBytes: number;
};

export const WORK_POOL_LIMITS = {
  "heavy-sidecar": {
    slots: LIMITS.workPoolHeavySidecarSlots,
    bytes: LIMITS.workPoolHeavySidecarBytes,
    maxWaiters: LIMITS.workPoolHeavySidecarMaxWaiters,
    maxWaitMs: LIMITS.workPoolHeavySidecarMaxWaitMs,
    deadlineMs: LIMITS.workPoolHeavySidecarDeadlineMs,
    memoryCloseAt: 0.6,
    childRssBytes: LIMITS.pdfRenderWorkerRssMaxBytes,
  },
  "file-scan": {
    slots: LIMITS.workPoolFileScanSlots,
    bytes: LIMITS.workPoolFileScanBytes,
    maxWaiters: LIMITS.workPoolFileScanMaxWaiters,
    maxWaitMs: LIMITS.workPoolFileScanMaxWaitMs,
    deadlineMs: LIMITS.workPoolFileScanDeadlineMs,
    // Scans already hold the upload's bytes; the slot bounds their CPU, and
    // refusing on memory would fail ordinary uploads on a busy process.
    memoryCloseAt: Number.POSITIVE_INFINITY,
    childRssBytes: 0,
  },
  "pdf-render": {
    slots: LIMITS.workPoolPdfRenderSlots,
    // The slot is the bound: one source of any admitted size runs alone.
    bytes: LIMITS.fileDerivativeSourceMaxBytes,
    maxWaiters: LIMITS.workPoolPdfRenderMaxWaiters,
    maxWaitMs: LIMITS.workPoolPdfRenderMaxWaitMs,
    // The worker's own timeout stops it first; the deadline kills a run
    // that outlives that by more than the worker's start-up.
    deadlineMs: LIMITS.pdfRenderTimeoutMs + 10_000,
    // The memory a render uses is the worker's, which this process's RSS
    // does not show; the worker's ceiling bounds it instead.
    memoryCloseAt: Number.POSITIVE_INFINITY,
    childRssBytes: LIMITS.pdfRenderWorkerRssMaxBytes,
  },
  "document-mask": {
    slots: LIMITS.workPoolDocumentMaskSlots,
    // The slot is the bound: one text of any admitted size is searched alone.
    bytes: LIMITS.extractedContentMaxChars,
    maxWaiters: LIMITS.workPoolDocumentMaskMaxWaiters,
    maxWaitMs: LIMITS.workPoolDocumentMaskMaxWaitMs,
    // The worker's own timeout stops it first.
    deadlineMs: LIMITS.documentMaskSearchTimeoutMs + 5000,
    memoryCloseAt: 0.6,
    childRssBytes: LIMITS.documentMaskWorkerRssMaxBytes,
  },
  "chat-script": {
    slots: LIMITS.workPoolChatScriptSlots,
    // Scripts declare no bytes; the slot is the bound.
    bytes: 0,
    maxWaiters: LIMITS.workPoolChatScriptMaxWaiters,
    maxWaitMs: LIMITS.workPoolChatScriptMaxWaitMs,
    deadlineMs: LIMITS.workPoolChatScriptDeadlineMs,
    // The memory is the script process's, bounded by its own ceiling.
    memoryCloseAt: Number.POSITIVE_INFINITY,
    childRssBytes: LIMITS.chatScriptWorkerRssMaxBytes,
  },
  "docx-light": {
    slots: LIMITS.workPoolDocxLightSlots,
    bytes: 0,
    maxWaiters: LIMITS.workPoolDocxLightMaxWaiters,
    maxWaitMs: LIMITS.workPoolDocxLightMaxWaitMs,
    deadlineMs: LIMITS.workPoolDocxLightDeadlineMs,
    memoryCloseAt: Number.POSITIVE_INFINITY,
    // The persistent light worker holds its 512 MiB child-worker reservation
    // for its entire live lifetime (including idle time) via
    // `acquireChildWorkerRss` rather than per-call release.
    childRssBytes: 0,
  },
  "docx-heavy": {
    slots: LIMITS.workPoolDocxHeavySlots,
    bytes: 0,
    maxWaiters: LIMITS.workPoolDocxHeavyMaxWaiters,
    maxWaitMs: LIMITS.workPoolDocxHeavyMaxWaitMs,
    deadlineMs: LIMITS.workPoolDocxHeavyDeadlineMs,
    memoryCloseAt: Number.POSITIVE_INFINITY,
    childRssBytes: LIMITS.docxHeavyWorkerRssMaxBytes,
  },
} as const satisfies Record<WorkPool, WorkPoolLimits>;
