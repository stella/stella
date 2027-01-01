import { panic, Result } from "better-result";
import { deserialize, serialize } from "node:v8";

import { MalformedXmlReferenceError, XmlReadError } from "@stll/docx-core/xml";
import { XmlResourceLimitError } from "@stll/docx-core/xml/limits";
import { ZipError } from "@stll/docx-core/zip";
import { DocxArchiveError } from "@stll/docx-utils";
import {
  type docxToMarkdown,
  type extractDocumentStyleSetFromDocx,
  type extractDocxText,
  FolioDocxPackageInspectionError,
  InvalidBilingualDocumentOptionsError,
  InvalidFolioOptionsError,
  type parseDocx,
  type readBilingualDocx,
} from "@stll/folio-core/server";
import { sha256Hex } from "@stll/sha256/bun";
import { Temporal } from "@stll/time";

import { captureDetachedRejection } from "@/api/lib/analytics/capture";
import {
  SUBPROCESS_TERMINATION_REASON,
  SubprocessError,
} from "@/api/lib/errors/tagged-errors";
import {
  DOCUMENT_PARSER_LIMIT_MESSAGE,
  DocumentParserLimitError,
} from "@/api/lib/file-scan/docx-parser-errors";
import type { SerializedDocxRefusal } from "@/api/lib/file-scan/docx-parser-worker";
import { LIMITS } from "@/api/lib/limits";
import {
  acquireChildWorkerRss,
  notifyIdleChildAvailable,
  registerIdleChildEvictor,
  WorkRefusal,
} from "@/api/lib/load/work-admission";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import {
  resolveRuntimeWorkerPath,
  RUNTIME_WORKER_FILES,
} from "@/api/lib/runtime-worker-path";
import {
  type BinaryMessageWorker,
  openBinaryMessageWorker,
  WORKER_FRAME_OVERFLOW_MESSAGE,
} from "@/api/lib/subprocess";

import rootManifest from "../../../../../package.json" with { type: "json" };

/**
 * Parser version derived from the workspace `@stll/folio-core` catalog entry so
 * upgrading folio-core automatically invalidates cached open-check refusals.
 */
export const DOCX_PARSER_VERSION = `folio-core@${rootManifest.catalog["@stll/folio-core"]}`;

/**
 * Increment whenever worker code or parsing behavior in `docx-parser-host.ts`
 * or `docx-parser-worker.ts` changes so court rows parked by the brake wake up
 * automatically without a bulk write.
 */
export const DOCX_PARSER_WORKER_REVISION = 1;

/**
 * Full version string stored on court reconciliation rows parked by the brake.
 * Encodes folio-core version, worker revision, and the active memory/time/size
 * limits so raising a limit or upgrading folio/worker wakes parked rows once.
 */
export const buildDocxParserBrakeVersion = ({
  parserVersion = DOCX_PARSER_VERSION,
  workerRevision = DOCX_PARSER_WORKER_REVISION,
  maxRssBytes = LIMITS.docxLightWorkerRssMaxBytes,
  timeoutMs = LIMITS.docxLightTimeoutMs,
  maxOutputBytes = LIMITS.docxLightMaxOutputBytes,
}: {
  readonly parserVersion?: string | undefined;
  readonly workerRevision?: number | undefined;
  readonly maxRssBytes?: number | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxOutputBytes?: number | undefined;
} = {}): string =>
  `${parserVersion}+w${String(workerRevision)}+m${String(Math.round(maxRssBytes / (1024 * 1024)))}+t${String(Math.round(timeoutMs / 1000))}+o${String(Math.round(maxOutputBytes / (1024 * 1024)))}`;

export const DOCX_PARSER_BRAKE_VERSION = buildDocxParserBrakeVersion();

const DEFAULT_WORKER_PATH = resolveRuntimeWorkerPath({
  outputFile: RUNTIME_WORKER_FILES.docxParser,
  sourceDir: import.meta.dir,
  sourceFile: "docx-parser-worker.ts",
});

const DOCX_PARSER_CRASH_SINK = failureSink({
  event: "docx_parser.worker_crashed",
  expected: [],
});

export type DocxLightOpResultMap = {
  readonly parseDocx: Awaited<ReturnType<typeof parseDocx>>;
  readonly docxToMarkdown: Awaited<ReturnType<typeof docxToMarkdown>>;
  readonly extractDocxText: Awaited<ReturnType<typeof extractDocxText>>;
  readonly readBilingualDocx: Awaited<ReturnType<typeof readBilingualDocx>>;
  readonly extractDocumentStyleSet: Awaited<
    ReturnType<typeof extractDocumentStyleSetFromDocx>
  >;
  readonly openCheck: { readonly ok: true };
  readonly editCheck: { readonly editable: boolean };
};

export type DocxLightOp = keyof DocxLightOpResultMap;
export type DocxLightPriority = "interactive" | "background";
export type DocxLightCaller = "product" | "court";

export type DocxParserOutcome =
  | "ok"
  | "timeout"
  | "memory"
  | "size"
  | "cancelled"
  | "refused"
  | "crashed"
  | "busy";

type OutcomeCounts = Record<DocxParserOutcome, number>;

type WorkerResponseEnvelope =
  | {
      readonly id: number;
      readonly ok: true;
      readonly result: unknown;
      readonly rssBytes: number;
    }
  | {
      readonly id: number;
      readonly ok: false;
      readonly refusal: SerializedDocxRefusal;
      readonly rssBytes: number;
    };

type PendingCall = {
  readonly id: number;
  readonly op: string;
  readonly resolve: (response: WorkerResponseEnvelope) => void;
  readonly reject: (error: unknown) => void;
};

type QueuedTurn = {
  readonly priority: DocxLightPriority;
  readonly resolve: () => void;
  readonly reject: (error: WorkRefusal) => void;
  readonly cancelTimer: () => void;
};

export type DocxLightWorkerHostOptions = {
  readonly workerPath?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxRssBytes?: number | undefined;
  readonly softRecycleRssBytes?: number | undefined;
  readonly idleMs?: number | undefined;
  readonly maxFrameBytes?: number | undefined;
  readonly parserVersion?: string | undefined;
  readonly openCheckCacheMaxEntries?: number | undefined;
  readonly openCheckTimeoutTtlMs?: number | undefined;
  readonly nowMs?: (() => number) | undefined;
  readonly interactiveMaxWaiters?: number | undefined;
  readonly backgroundMaxWaiters?: number | undefined;
  readonly interactiveMaxWaitMs?: number | undefined;
  readonly backgroundMaxWaitMs?: number | undefined;
  readonly interactiveTotalDeadlineMs?: number | undefined;
};

type OpenCheckCacheEntry =
  | { readonly kind: "ok" }
  | { readonly kind: "permanent"; readonly reason: "memory" | "size" }
  | { readonly kind: "timeout"; readonly expiresAtMs: number };
const DEFAULT_OPEN_CHECK_CACHE_MAX = 2000;

export type DocxTypedRefusalError =
  | DocxArchiveError
  | FolioDocxPackageInspectionError
  | InvalidBilingualDocumentOptionsError
  | InvalidFolioOptionsError
  | XmlResourceLimitError
  | XmlReadError
  | MalformedXmlReferenceError
  | ZipError;

export type DocxHostError =
  | DocxTypedRefusalError
  | DocumentParserLimitError
  | WorkRefusal
  | SubprocessError;

export const reconstructRefusal = (
  refusal: SerializedDocxRefusal,
): DocxTypedRefusalError | null => {
  switch (refusal.kind) {
    case "DocxArchiveError":
      return new DocxArchiveError({
        reason: refusal.reason,
        message: "Invalid archive",
      });
    case "DocxEncryptionError":
      return new DocxArchiveError({
        reason: "load-failed",
        message: "Invalid or encrypted Word archive",
      });
    case "DocxParseError":
      return new DocxArchiveError({
        reason: "load-failed",
        message: "Invalid archive",
      });
    case "FolioDocxPackageInspectionError":
      return new FolioDocxPackageInspectionError({
        code: refusal.code,
        message: "Document package inspection failed",
      });
    case "InvalidBilingualDocumentOptionsError":
      return new InvalidBilingualDocumentOptionsError({
        option: refusal.option,
        message: "Invalid bilingual document options",
      });
    case "InvalidFolioOptionsError":
      return new InvalidFolioOptionsError({
        entry: refusal.entry,
        path: refusal.path,
        reason: refusal.reason,
        message: "Invalid document parser options",
      });
    case "XmlResourceLimitError":
      return new XmlResourceLimitError({
        message: refusal.message,
        limit: refusal.limit,
        ...(refusal.partPath === undefined
          ? {}
          : { partPath: refusal.partPath }),
        observed: refusal.observed,
        allowed: refusal.allowed,
      });
    case "XmlReadError":
      return new XmlReadError({
        message: "XML part could not be read",
        reason: refusal.reason,
      });
    case "MalformedXmlReferenceError":
      return new MalformedXmlReferenceError({
        message: "Document part contains a malformed XML reference",
        kind: refusal.refKind,
        part: refusal.part,
        offset: refusal.offset,
        reference: refusal.reference,
      });
    case "ZipError":
      return new ZipError({
        message: "Invalid ZIP archive",
        reason: refusal.reason,
        ...(refusal.path === undefined ? {} : { path: refusal.path }),
      });
    case "unknown":
      return null;
    default: {
      refusal satisfies never;
      return panic("Unhandled serialized DOCX refusal");
    }
  }
};

const isResponseEnvelope = (value: unknown): value is WorkerResponseEnvelope =>
  typeof value === "object" &&
  value !== null &&
  "id" in value &&
  typeof value.id === "number" &&
  "ok" in value &&
  typeof value.ok === "boolean" &&
  "rssBytes" in value &&
  typeof value.rssBytes === "number";

const putBounded = <K, V>(
  map: Map<K, V>,
  maxEntries: number,
  key: K,
  val: V,
) => {
  if (map.size >= maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) {
      map.delete(oldest);
    }
  }
  map.set(key, val);
};

const docxSubprocessError = (
  fields: ConstructorParameters<typeof SubprocessError>[0] & {
    readonly workerStarted: boolean;
  },
): SubprocessError => new SubprocessError(fields);

const classifyWorkerFailure = ({
  error,
  op,
  timedOut,
  deadlineShortened,
  workerReady,
  callerCancelled,
  durationMs,
  recordOutcome,
}: {
  error: unknown;
  op: string;
  timedOut: boolean;
  deadlineShortened: boolean;
  workerReady: boolean;
  callerCancelled: boolean;
  durationMs: number;
  recordOutcome: (
    op: string,
    outcome: DocxParserOutcome,
    durationMs: number,
  ) => void;
}): DocxHostError => {
  if (callerCancelled) {
    recordOutcome(op, "cancelled", durationMs);
    if (
      WorkRefusal.is(error) ||
      (SubprocessError.is(error) &&
        error.termination?.reason === SUBPROCESS_TERMINATION_REASON.cancelled)
    ) {
      return error;
    }
    return docxSubprocessError({
      exitCode: null,
      message: "DOCX parser worker cancelled",
      termination: {
        reason: SUBPROCESS_TERMINATION_REASON.cancelled,
        signalCode: "SIGKILL",
      },
      workerStarted: workerReady,
      cause: error,
    });
  }
  if (timedOut) {
    if (deadlineShortened || !workerReady) {
      recordOutcome(op, "busy", durationMs);
      return new WorkRefusal({
        message: "Work capacity is unavailable",
        reason: "busy",
        retryAfterMs: 1000,
        pool: "docx-light",
      });
    }
    recordOutcome(op, "timeout", durationMs);
    return new DocumentParserLimitError({
      message: DOCUMENT_PARSER_LIMIT_MESSAGE,
      reason: "timeout",
      op,
    });
  }
  if (
    SubprocessError.is(error) &&
    error.message === WORKER_FRAME_OVERFLOW_MESSAGE
  ) {
    recordOutcome(op, "size", durationMs);
    return new DocumentParserLimitError({
      message: DOCUMENT_PARSER_LIMIT_MESSAGE,
      reason: "size",
      op,
    });
  }
  if (
    SubprocessError.is(error) &&
    error.termination?.reason === SUBPROCESS_TERMINATION_REASON.memory
  ) {
    if (!workerReady) {
      recordOutcome(op, "busy", durationMs);
      return new WorkRefusal({
        message: "Work capacity is unavailable",
        reason: "busy",
        retryAfterMs: 1000,
        pool: "docx-light",
      });
    }
    recordOutcome(op, "memory", durationMs);
    return new DocumentParserLimitError({
      message: DOCUMENT_PARSER_LIMIT_MESSAGE,
      reason: "memory",
      op,
    });
  }
  if (WorkRefusal.is(error)) {
    recordOutcome(
      op,
      error.reason === "aborted" ? "cancelled" : "busy",
      durationMs,
    );
    return error;
  }
  if (
    SubprocessError.is(error) &&
    error.termination?.reason === SUBPROCESS_TERMINATION_REASON.timeout
  ) {
    if (deadlineShortened || !workerReady) {
      recordOutcome(op, "busy", durationMs);
      return new WorkRefusal({
        message: "Work capacity is unavailable",
        reason: "busy",
        retryAfterMs: 1000,
        pool: "docx-light",
      });
    }
    recordOutcome(op, "timeout", durationMs);
    return new DocumentParserLimitError({
      message: DOCUMENT_PARSER_LIMIT_MESSAGE,
      reason: "timeout",
      op,
    });
  }
  let crash: SubprocessError;
  if (!SubprocessError.is(error)) {
    crash = docxSubprocessError({
      exitCode: null,
      message: "DOCX parser worker failed unexpectedly",
      termination: null,
      workerStarted: workerReady,
      cause: error,
    });
  } else if (error.workerStarted === undefined) {
    crash = docxSubprocessError({
      message: error.message,
      exitCode: error.exitCode,
      termination: error.termination,
      cause: error.cause,
      workerStarted: workerReady,
    });
  } else {
    crash = error;
  }
  recordOutcome(op, "crashed", durationMs);
  observeFailure(crash, {
    sink: DOCX_PARSER_CRASH_SINK,
    ctx: { operation: op },
  });
  return crash;
};

const DOCX_WORKER_UNREADY_STREAK_THRESHOLD = 3;
const DOCX_WORKER_UNREADY_ALERT_COOLDOWN_MS = 60 * 60 * 1000;

type ManagedWorker = {
  readonly worker: BinaryMessageWorker;
  releaseChildRss: (() => void) | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  activeCall: PendingCall | null;
  ready: boolean;
  unreadyCounted: boolean;
  disposed: boolean;
};

const isReadyEnvelope = (value: unknown): boolean =>
  typeof value === "object" &&
  value !== null &&
  "ready" in value &&
  value.ready === true;

type WorkerSlotState = {
  current: ManagedWorker | null;
  nextRequestId: number;
  consecutiveUnreadyStarts: number;
  lastUnreadyStreakAlertAtMs: number | null;
};

const recordUnreadyStart = (
  state: WorkerSlotState,
  nowMs: () => number,
  op: string,
): void => {
  state.consecutiveUnreadyStarts += 1;
  if (state.consecutiveUnreadyStarts < DOCX_WORKER_UNREADY_STREAK_THRESHOLD) {
    return;
  }
  const now = nowMs();
  if (
    state.lastUnreadyStreakAlertAtMs !== null &&
    now - state.lastUnreadyStreakAlertAtMs <
      DOCX_WORKER_UNREADY_ALERT_COOLDOWN_MS
  ) {
    return;
  }
  state.lastUnreadyStreakAlertAtMs = now;
  logger.error("docx_parser.worker_unready_streak", {
    consecutiveUnreadyStarts: state.consecutiveUnreadyStarts,
    op,
  });
};

const markWorkerReady = (
  state: WorkerSlotState,
  managed: ManagedWorker,
): void => {
  managed.ready = true;
  state.consecutiveUnreadyStarts = 0;
};

const trackUnreadyFailure = ({
  state,
  managed,
  callState,
  deadlineShortened,
  error,
  nowMs,
  op,
}: {
  state: WorkerSlotState;
  managed: ManagedWorker | null;
  callState: { timedOut: boolean; callerCancelled: boolean };
  deadlineShortened: boolean;
  error: unknown;
  nowMs: () => number;
  op: string;
}): void => {
  if (callState.callerCancelled || (callState.timedOut && deadlineShortened)) {
    return;
  }
  if (managed !== null && !managed.ready && !managed.unreadyCounted) {
    managed.unreadyCounted = true;
    recordUnreadyStart(state, nowMs, op);
  } else if (
    managed === null &&
    !callState.timedOut &&
    SubprocessError.is(error)
  ) {
    recordUnreadyStart(state, nowMs, op);
  }
};

const createPriorityGate = ({
  interactiveMaxWaiters,
  backgroundMaxWaiters,
  interactiveMaxWaitMs,
  backgroundMaxWaitMs,
}: {
  interactiveMaxWaiters: number;
  backgroundMaxWaiters: number;
  interactiveMaxWaitMs: number;
  backgroundMaxWaitMs: number;
}) => {
  let busy = false;
  const interactiveQueue: QueuedTurn[] = [];
  const backgroundQueue: QueuedTurn[] = [];

  const acquire = async (
    priority: DocxLightPriority,
    signal?: AbortSignal,
    maxWaitMsOverride?: number,
  ): Promise<Result<() => void, WorkRefusal>> => {
    if (signal?.aborted) {
      return Result.err(
        new WorkRefusal({
          message: "Work cancelled",
          reason: "aborted",
          retryAfterMs: 0,
          pool: "docx-light",
        }),
      );
    }
    if (!busy) {
      busy = true;
      return Result.ok(release);
    }
    const queue =
      priority === "interactive" ? interactiveQueue : backgroundQueue;
    const maxWaiters =
      priority === "interactive" ? interactiveMaxWaiters : backgroundMaxWaiters;
    const baseMaxWaitMs =
      priority === "interactive" ? interactiveMaxWaitMs : backgroundMaxWaitMs;
    const maxWaitMs =
      maxWaitMsOverride === undefined
        ? baseMaxWaitMs
        : Math.min(baseMaxWaitMs, Math.max(0, maxWaitMsOverride));
    if (queue.length >= maxWaiters || maxWaitMs <= 0) {
      return Result.err(
        new WorkRefusal({
          message: "Work capacity is unavailable",
          reason: "busy",
          retryAfterMs: 1000,
          pool: "docx-light",
        }),
      );
    }
    return await new Promise<Result<() => void, WorkRefusal>>((resolve) => {
      const removeFromQueue = (item: QueuedTurn) => {
        const idx = queue.indexOf(item);
        if (idx !== -1) {
          queue.splice(idx, 1);
        }
      };
      const onAbort = () => {
        clearTimeout(waitTimer);
        removeFromQueue(turn);
        resolve(
          Result.err(
            new WorkRefusal({
              message: "Work cancelled",
              reason: "aborted",
              retryAfterMs: 0,
              pool: "docx-light",
            }),
          ),
        );
      };
      const waitTimer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        removeFromQueue(turn);
        resolve(
          Result.err(
            new WorkRefusal({
              message: "Work capacity is unavailable",
              reason: "busy",
              retryAfterMs: 1000,
              pool: "docx-light",
            }),
          ),
        );
      }, maxWaitMs);
      const turn: QueuedTurn = {
        priority,
        resolve: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve(Result.ok(release));
        },
        reject: (err) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(Result.err(err));
        },
        cancelTimer: () => {
          clearTimeout(waitTimer);
        },
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      queue.push(turn);
    });
  };

  const release = (): void => {
    const next = interactiveQueue.shift() ?? backgroundQueue.shift();
    if (next === undefined) {
      busy = false;
      return;
    }
    next.cancelTimer();
    next.resolve();
  };

  return { acquire, isHeld: () => busy };
};

const createWorkerLifecycle = ({
  state,
  isTurnHeld,
  workerPath,
  maxRssBytes,
  maxFrameBytes,
  idleMs,
  rssAcquireMaxWaitMs,
}: {
  state: WorkerSlotState;
  isTurnHeld: () => boolean;
  workerPath: string;
  maxRssBytes: number;
  maxFrameBytes: number;
  idleMs: number;
  rssAcquireMaxWaitMs: number;
}) => {
  const clearIdleTimer = (managed: ManagedWorker): void => {
    if (managed.idleTimer !== null) {
      clearTimeout(managed.idleTimer);
      managed.idleTimer = null;
    }
  };

  const disposeManaged = (managed: ManagedWorker | null): void => {
    if (managed === null || managed.disposed) {
      return;
    }
    managed.disposed = true;
    clearIdleTimer(managed);
    if (state.current === managed) {
      state.current = null;
    }
    const release = managed.releaseChildRss;
    if (release !== null) {
      managed.releaseChildRss = null;
      release();
    }
    managed.worker.kill();
  };

  const rejectManagedCall = (
    managed: ManagedWorker,
    error: SubprocessError,
  ): void => {
    const pending = managed.activeCall;
    managed.activeCall = null;
    disposeManaged(managed);
    pending?.reject(error);
  };

  const scheduleIdleRecycle = (managed: ManagedWorker): void => {
    if (managed.disposed) {
      return;
    }
    clearIdleTimer(managed);
    managed.idleTimer = setTimeout(() => {
      if (state.current === managed && !isTurnHeld()) {
        disposeManaged(managed);
      }
    }, idleMs);
    managed.idleTimer.unref();
  };

  const evictIfIdle = (): boolean => {
    if (state.current !== null && !isTurnHeld()) {
      disposeManaged(state.current);
      return true;
    }
    return false;
  };

  const ensureWorker = async (
    signal?: AbortSignal,
  ): Promise<Result<ManagedWorker, SubprocessError | WorkRefusal>> => {
    if (state.current !== null && !state.current.disposed) {
      return Result.ok(state.current);
    }
    const rssReservation = await acquireChildWorkerRss({
      bytes: maxRssBytes,
      maxWaitMs: rssAcquireMaxWaitMs,
      signal,
    });
    if (Result.isError(rssReservation)) {
      const err = rssReservation.error;
      return Result.err(
        new WorkRefusal({
          message: err.message,
          reason: err.reason,
          retryAfterMs: err.retryAfterMs,
          pool: "docx-light",
        }),
      );
    }
    let managedRef: ManagedWorker | null = null;
    const opened = openBinaryMessageWorker({
      workerPath,
      maxRssBytes,
      maxFrameBytes,
      onFrame: (frame) => {
        const managed = managedRef;
        if (managed === null) {
          return;
        }
        const decodedResult = Result.try({
          try: (): unknown => deserialize(frame),
          catch: (error) =>
            docxSubprocessError({
              cause: error,
              exitCode: null,
              message: "DOCX parser worker returned unreadable binary frame",
              termination: null,
              workerStarted: managed.ready,
            }),
        });
        if (Result.isError(decodedResult)) {
          if (managed.activeCall !== null) {
            rejectManagedCall(managed, decodedResult.error);
          }
          return;
        }
        const decoded = decodedResult.value;
        if (isReadyEnvelope(decoded)) {
          markWorkerReady(state, managed);
          return;
        }
        const pending = managed.activeCall;
        if (pending === null) {
          return;
        }
        if (!isResponseEnvelope(decoded) || decoded.id !== pending.id) {
          rejectManagedCall(
            managed,
            docxSubprocessError({
              exitCode: null,
              message: "DOCX parser worker returned invalid response envelope",
              termination: null,
              workerStarted: managed.ready,
            }),
          );
          return;
        }
        markWorkerReady(state, managed);
        managed.activeCall = null;
        pending.resolve(decoded);
      },
    });
    if (Result.isError(opened)) {
      rssReservation.value();
      return Result.err(
        docxSubprocessError({
          message: opened.error.message,
          exitCode: opened.error.exitCode,
          termination: opened.error.termination,
          cause: opened.error.cause,
          workerStarted: false,
        }),
      );
    }
    const managed: ManagedWorker = {
      worker: opened.value,
      releaseChildRss: rssReservation.value,
      idleTimer: null,
      activeCall: null,
      ready: false,
      unreadyCounted: false,
      disposed: false,
    };
    managedRef = managed;
    state.current = managed;
    // Start reading stdout immediately — never defer via `detached()` /
    // `afterTransactionsEnd()`, or a cold worker start inside a transaction
    // deadlocks waiting for its own response frame.
    const watchWorkerExit = async (): Promise<void> => {
      const exitResult = await managed.worker.readToExit();
      disposeManaged(managed);
      const pending = managed.activeCall;
      if (pending !== null) {
        managed.activeCall = null;
        pending.reject(
          Result.isError(exitResult)
            ? docxSubprocessError({
                message: exitResult.error.message,
                exitCode: exitResult.error.exitCode,
                termination: exitResult.error.termination,
                workerStarted: managed.ready,
                cause: exitResult.error.cause,
              })
            : docxSubprocessError({
                exitCode: 0,
                message: "DOCX parser worker exited before answering",
                termination: null,
                workerStarted: managed.ready,
              }),
        );
      }
    };
    captureDetachedRejection(watchWorkerExit(), "docx-parser.worker-exit");
    return Result.ok(managed);
  };

  return {
    clearIdleTimer,
    disposeManaged,
    scheduleIdleRecycle,
    evictIfIdle,
    ensureWorker,
  };
};

const isDocxLightOpResult = <TOp extends DocxLightOp>(
  op: TOp,
  value: unknown,
): value is DocxLightOpResultMap[TOp] => {
  switch (op) {
    case "docxToMarkdown":
      return typeof value === "string";
    case "readBilingualDocx":
      return Array.isArray(value);
    case "parseDocx":
    case "extractDocxText":
    case "extractDocumentStyleSet":
    case "openCheck":
      return typeof value === "object" && value !== null;
    case "editCheck":
      return (
        typeof value === "object" &&
        value !== null &&
        "editable" in value &&
        typeof value.editable === "boolean"
      );
    default: {
      op satisfies never;
      return panic("Unsupported DOCX light worker op");
    }
  }
};

const isTypedFolioRefusal = (error: unknown): error is DocxTypedRefusalError =>
  DocxArchiveError.is(error) ||
  FolioDocxPackageInspectionError.is(error) ||
  InvalidBilingualDocumentOptionsError.is(error) ||
  InvalidFolioOptionsError.is(error) ||
  XmlResourceLimitError.is(error) ||
  XmlReadError.is(error) ||
  MalformedXmlReferenceError.is(error) ||
  ZipError.is(error);

const acquireLiveWorkerForCall = async ({
  lifecycle,
  waitSignal,
  callState,
}: {
  readonly lifecycle: ReturnType<typeof createWorkerLifecycle>;
  readonly waitSignal: AbortSignal;
  readonly callState: { timedOut: boolean; callerCancelled: boolean };
}): Promise<Result<ManagedWorker, WorkRefusal | SubprocessError>> => {
  const workerResult = await lifecycle.ensureWorker(waitSignal);
  if (Result.isError(workerResult)) {
    if (callState.timedOut) {
      return Result.err(
        docxSubprocessError({
          exitCode: null,
          message: "DOCX parser worker timed out while acquiring slot",
          termination: {
            reason: SUBPROCESS_TERMINATION_REASON.timeout,
            signalCode: "SIGKILL",
          },
          workerStarted: false,
        }),
      );
    }
    return workerResult;
  }
  const acquired = workerResult.value;
  if (callState.timedOut || callState.callerCancelled) {
    lifecycle.disposeManaged(acquired);
    return Result.err(
      docxSubprocessError({
        exitCode: null,
        message: callState.timedOut
          ? "DOCX parser worker timed out before dispatch"
          : "DOCX parser worker cancelled before dispatch",
        termination: {
          reason: callState.timedOut
            ? SUBPROCESS_TERMINATION_REASON.timeout
            : SUBPROCESS_TERMINATION_REASON.cancelled,
          signalCode: "SIGKILL",
        },
        workerStarted: false,
      }),
    );
  }
  return Result.ok(acquired);
};

const serializeWorkerRequest = ({
  id,
  op,
  bytes,
  options,
}: {
  id: number;
  op: DocxLightOp;
  bytes: ArrayBuffer;
  options?: unknown;
}): Result<Buffer, SubprocessError> =>
  Result.try({
    try: () =>
      serialize({
        id,
        op,
        docxBytes: new Uint8Array(bytes),
        ...(options === undefined ? {} : { options }),
      }),
    catch: (error) =>
      docxSubprocessError({
        cause: error,
        exitCode: null,
        message: "DOCX parser request could not be serialized",
        termination: null,
        workerStarted: false,
      }),
  });

const executeOnWorker = async <TOp extends DocxLightOp>({
  state,
  lifecycle,
  softRecycleRssBytes,
  recordOutcome,
  op,
  bytes,
  options,
  signal,
  effectiveTimeoutMs,
  deadlineShortened,
  startedAt,
  nowMs,
}: {
  readonly state: WorkerSlotState;
  readonly lifecycle: ReturnType<typeof createWorkerLifecycle>;
  readonly softRecycleRssBytes: number;
  readonly recordOutcome: (
    op: string,
    outcome: DocxParserOutcome,
    durationMs: number,
  ) => void;
  readonly op: TOp;
  readonly bytes: ArrayBuffer;
  readonly options?: unknown;
  readonly signal?: AbortSignal | undefined;
  readonly effectiveTimeoutMs: number;
  readonly deadlineShortened: boolean;
  readonly startedAt: number;
  readonly nowMs: () => number;
}): Promise<Result<DocxLightOpResultMap[TOp], DocxHostError>> => {
  const callState = { timedOut: false, callerCancelled: false };
  const callAbort = new AbortController();
  const waitSignal =
    signal === undefined
      ? callAbort.signal
      : AbortSignal.any([signal, callAbort.signal]);
  let managed: ManagedWorker | null = null;

  const onAbort = () => {
    callState.callerCancelled = true;
    callAbort.abort();
    lifecycle.disposeManaged(managed);
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  const callTimer = setTimeout(() => {
    callState.timedOut = true;
    callAbort.abort();
    lifecycle.disposeManaged(managed);
  }, effectiveTimeoutMs);

  const acquireLiveWorker = async () =>
    await acquireLiveWorkerForCall({ lifecycle, waitSignal, callState });

  const mapWorkerFailure = (error: unknown): DocxHostError => {
    trackUnreadyFailure({
      state,
      managed,
      callState,
      deadlineShortened,
      error,
      nowMs,
      op,
    });
    return isTypedFolioRefusal(error)
      ? error
      : classifyWorkerFailure({
          error,
          op,
          timedOut: callState.timedOut,
          deadlineShortened,
          workerReady: managed?.ready ?? false,
          callerCancelled: callState.callerCancelled,
          durationMs: performance.now() - startedAt,
          recordOutcome,
        });
  };

  try {
    const firstAcquire = await acquireLiveWorker();
    if (Result.isError(firstAcquire)) {
      return Result.err(mapWorkerFailure(firstAcquire.error));
    }
    managed = firstAcquire.value;
    if (managed.disposed) {
      const retryAcquire = await acquireLiveWorker();
      if (Result.isError(retryAcquire)) {
        return Result.err(mapWorkerFailure(retryAcquire.error));
      }
      managed = retryAcquire.value;
    }
    lifecycle.clearIdleTimer(managed);

    const id = state.nextRequestId;
    state.nextRequestId += 1;
    const framePayloadResult = serializeWorkerRequest({
      id,
      op,
      bytes,
      options,
    });
    if (Result.isError(framePayloadResult)) {
      lifecycle.scheduleIdleRecycle(managed);
      return Result.err(mapWorkerFailure(framePayloadResult.error));
    }
    const framePayload = framePayloadResult.value;

    const pending = Promise.withResolvers<WorkerResponseEnvelope>();
    if (managed.disposed) {
      lifecycle.disposeManaged(managed);
      const refreshed = await acquireLiveWorker();
      if (Result.isError(refreshed)) {
        return Result.err(mapWorkerFailure(refreshed.error));
      }
      managed = refreshed.value;
      lifecycle.clearIdleTimer(managed);
    }
    managed.activeCall = {
      id,
      op,
      resolve: pending.resolve,
      reject: pending.reject,
    };
    if (!managed.worker.sendFrame(framePayload)) {
      managed.activeCall = null;
      lifecycle.disposeManaged(managed);
      const respawned = await acquireLiveWorker();
      if (Result.isError(respawned)) {
        return Result.err(mapWorkerFailure(respawned.error));
      }
      managed = respawned.value;
      lifecycle.clearIdleTimer(managed);
      managed.activeCall = {
        id,
        op,
        resolve: pending.resolve,
        reject: pending.reject,
      };
      if (!managed.worker.sendFrame(framePayload)) {
        managed.activeCall = null;
        lifecycle.disposeManaged(managed);
        return Result.err(
          mapWorkerFailure(
            docxSubprocessError({
              exitCode: null,
              message:
                "DOCX parser worker pipe closed before receiving request",
              termination: null,
              workerStarted: false,
            }),
          ),
        );
      }
    }
    const responseResult = await Result.tryPromise({
      try: async () => await pending.promise,
      catch: (error) => error,
    });
    if (Result.isError(responseResult)) {
      return Result.err(mapWorkerFailure(responseResult.error));
    }
    const response = responseResult.value;
    if (response.rssBytes > softRecycleRssBytes) {
      lifecycle.disposeManaged(managed);
    } else {
      lifecycle.scheduleIdleRecycle(managed);
    }
    if (!response.ok) {
      const typed = reconstructRefusal(response.refusal);
      if (typed !== null) {
        recordOutcome(op, "refused", performance.now() - startedAt);
        return Result.err(typed);
      }
      const crash = docxSubprocessError({
        exitCode: 0,
        message: "DOCX parser worker failed unexpectedly",
        termination: null,
        workerStarted: true,
      });
      return Result.err(mapWorkerFailure(crash));
    }
    if (!isDocxLightOpResult(op, response.result)) {
      return Result.err(
        mapWorkerFailure(
          docxSubprocessError({
            exitCode: 0,
            message: "DOCX parser worker returned unexpected result shape",
            termination: null,
            workerStarted: false,
          }),
        ),
      );
    }
    recordOutcome(op, "ok", performance.now() - startedAt);
    return Result.ok(response.result);
  } finally {
    clearTimeout(callTimer);
    signal?.removeEventListener("abort", onAbort);
  }
};

const remainingInteractiveWorkTimeoutMs = ({
  baseTimeoutMs,
  interactiveDeadlineAt,
  op,
  startedAt,
  recordOutcome,
}: {
  baseTimeoutMs: number;
  interactiveDeadlineAt: number | undefined;
  op: string;
  startedAt: number;
  recordOutcome: (
    op: string,
    outcome: DocxParserOutcome,
    durationMs: number,
  ) => void;
}): Result<
  { effectiveTimeoutMs: number; deadlineShortened: boolean },
  WorkRefusal
> => {
  if (interactiveDeadlineAt === undefined) {
    return Result.ok({
      effectiveTimeoutMs: baseTimeoutMs,
      deadlineShortened: false,
    });
  }
  const remainingMs = Math.floor(interactiveDeadlineAt - performance.now());
  if (remainingMs <= 0) {
    recordOutcome(op, "busy", performance.now() - startedAt);
    return Result.err(
      new WorkRefusal({
        message: "Work capacity is unavailable",
        reason: "busy",
        retryAfterMs: 1000,
        pool: "docx-light",
      }),
    );
  }
  return Result.ok({
    effectiveTimeoutMs: Math.min(baseTimeoutMs, remainingMs),
    deadlineShortened: remainingMs < baseTimeoutMs,
  });
};

const createOpenCheckVerifier =
  ({
    execute,
    openCheckCache,
    openCheckCacheMaxEntries,
    openCheckTimeoutTtlMs,
    parserVersion,
    timeoutMs,
    nowMs,
  }: {
    execute: (args: {
      readonly op: "openCheck";
      readonly bytes: ArrayBuffer;
      readonly signal?: AbortSignal | undefined;
      readonly priority?: DocxLightPriority | undefined;
      readonly callTimeoutMs?: number | undefined;
    }) => Promise<Result<{ readonly ok: true }, DocxHostError>>;
    openCheckCache: Map<string, OpenCheckCacheEntry>;
    openCheckCacheMaxEntries: number;
    openCheckTimeoutTtlMs: number;
    parserVersion: string;
    timeoutMs: number;
    nowMs: () => number;
  }) =>
  async (
    bytes: ArrayBuffer,
    signal?: AbortSignal,
  ): Promise<Result<void, DocxHostError>> => {
    const hash = sha256Hex(new Uint8Array(bytes));
    const key = `${parserVersion}:${hash}`;
    const cached = openCheckCache.get(key);
    if (cached !== undefined) {
      if (cached.kind === "ok") {
        return Result.ok(undefined);
      }
      if (cached.kind === "permanent") {
        return Result.err(
          new DocumentParserLimitError({
            message: DOCUMENT_PARSER_LIMIT_MESSAGE,
            reason: cached.reason,
            op: "openCheck",
          }),
        );
      }
      if (nowMs() < cached.expiresAtMs) {
        return Result.err(
          new DocumentParserLimitError({
            message: DOCUMENT_PARSER_LIMIT_MESSAGE,
            reason: "timeout",
            op: "openCheck",
          }),
        );
      }
      openCheckCache.delete(key);
    }

    const openCheckTimeoutMs = Math.min(
      timeoutMs,
      LIMITS.docxLightOpenCheckTimeoutMs,
    );
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const checkResult = await execute({
        op: "openCheck",
        bytes,
        signal,
        priority: "interactive",
        callTimeoutMs: openCheckTimeoutMs,
      });
      if (Result.isOk(checkResult)) {
        putBounded(openCheckCache, openCheckCacheMaxEntries, key, {
          kind: "ok",
        });
        return Result.ok(undefined);
      }
      const error = checkResult.error;
      if (!DocumentParserLimitError.is(error)) {
        return Result.err(error);
      }
      if (error.reason === "timeout") {
        if (attempt === 0) {
          continue;
        }
        putBounded(openCheckCache, openCheckCacheMaxEntries, key, {
          kind: "timeout",
          expiresAtMs: nowMs() + openCheckTimeoutTtlMs,
        });
        return Result.err(error);
      }
      putBounded(openCheckCache, openCheckCacheMaxEntries, key, {
        kind: "permanent",
        reason: error.reason,
      });
      return Result.err(error);
    }
    return panic("openCheck verifier exhausted attempts without returning");
  };

/**
 * Persistent light-lane host for single-document DOCX parsing operations.
 *
 * - Exchanges raw binary length-prefixed `node:v8` frames (zero base64).
 * - Holds its `768 MiB` reservation in the shared child-worker budget for the
 *   worker's entire lifetime (with idle eviction when another pool needs RSS).
 * - Interactive callers jump ahead of background callers in the priority gate.
 * - Reconstructs closed-list typed folio-core refusals; unknown errors stay
 *   500 crashes; caller abort records `cancelled` (never crash).
 */
export const createDocxLightWorkerHost = ({
  workerPath = DEFAULT_WORKER_PATH,
  timeoutMs = LIMITS.docxLightTimeoutMs,
  maxRssBytes = LIMITS.docxLightWorkerRssMaxBytes,
  softRecycleRssBytes = LIMITS.docxLightWorkerSoftRecycleRssBytes,
  idleMs = LIMITS.docxLightWorkerIdleMs,
  maxFrameBytes = LIMITS.docxLightMaxOutputBytes,
  parserVersion = DOCX_PARSER_VERSION,
  openCheckCacheMaxEntries = DEFAULT_OPEN_CHECK_CACHE_MAX,
  openCheckTimeoutTtlMs = LIMITS.docxLightOpenCheckTimeoutTtlMs,
  nowMs = () => Temporal.Now.instant().epochMilliseconds,
  interactiveMaxWaiters = LIMITS.docxLightInteractiveMaxWaiters,
  backgroundMaxWaiters = LIMITS.docxLightBackgroundMaxWaiters,
  interactiveMaxWaitMs = LIMITS.docxLightInteractiveMaxWaitMs,
  backgroundMaxWaitMs = LIMITS.docxLightBackgroundMaxWaitMs,
  interactiveTotalDeadlineMs = LIMITS.docxLightInteractiveTotalDeadlineMs,
}: DocxLightWorkerHostOptions = {}) => {
  const state: WorkerSlotState = {
    current: null,
    nextRequestId: 1,
    consecutiveUnreadyStarts: 0,
    lastUnreadyStreakAlertAtMs: null,
  };
  const gate = createPriorityGate({
    interactiveMaxWaiters,
    backgroundMaxWaiters,
    interactiveMaxWaitMs,
    backgroundMaxWaitMs,
  });
  const lifecycle = createWorkerLifecycle({
    state,
    isTurnHeld: gate.isHeld,
    workerPath,
    maxRssBytes,
    maxFrameBytes,
    idleMs,
    rssAcquireMaxWaitMs: interactiveMaxWaitMs,
  });
  const unregisterEvictor = registerIdleChildEvictor(lifecycle.evictIfIdle);

  const outcomeCounts = new Map<string, OutcomeCounts>();
  const openCheckCache = new Map<string, OpenCheckCacheEntry>();

  const recordOutcome = (
    op: string,
    outcome: DocxParserOutcome,
    durationMs: number,
    caller: DocxLightCaller = "product",
  ): void => {
    if (caller === "court") {
      logger.info("docx_parser.court_outcome", {
        op,
        outcome,
        durationMs: Math.round(durationMs),
      });
      return;
    }
    let counts = outcomeCounts.get(op);
    if (counts === undefined) {
      counts = {
        ok: 0,
        timeout: 0,
        memory: 0,
        size: 0,
        cancelled: 0,
        refused: 0,
        crashed: 0,
        busy: 0,
      };
      outcomeCounts.set(op, counts);
    }
    counts[outcome] += 1;
    logger.info("docx_parser.outcome", {
      op,
      outcome,
      durationMs: Math.round(durationMs),
    });
  };

  const execute = async <TOp extends DocxLightOp>({
    op,
    bytes,
    options,
    signal,
    priority = "interactive",
    caller = "product",
    callTimeoutMs,
    deadlineAtMs,
  }: {
    readonly op: TOp;
    readonly bytes: ArrayBuffer;
    readonly options?: unknown;
    readonly signal?: AbortSignal | undefined;
    readonly priority?: DocxLightPriority | undefined;
    readonly caller?: DocxLightCaller | undefined;
    readonly callTimeoutMs?: number | undefined;
    readonly deadlineAtMs?: number | undefined;
  }): Promise<Result<DocxLightOpResultMap[TOp], DocxHostError>> => {
    const startedAt = performance.now();
    const recordCallOutcome = (
      callOp: string,
      outcome: DocxParserOutcome,
      durationMs: number,
    ): void => {
      recordOutcome(callOp, outcome, durationMs, caller);
    };
    const baseTimeoutMs = callTimeoutMs ?? timeoutMs;
    const interactiveDeadlineAt =
      priority === "interactive"
        ? (deadlineAtMs ?? startedAt + interactiveTotalDeadlineMs)
        : undefined;
    const queueWaitLimitMs =
      interactiveDeadlineAt === undefined
        ? undefined
        : Math.max(0, Math.floor(interactiveDeadlineAt - performance.now()));
    if (queueWaitLimitMs !== undefined && queueWaitLimitMs <= 0) {
      recordCallOutcome(op, "busy", performance.now() - startedAt);
      return Result.err(
        new WorkRefusal({
          message: "Work capacity is unavailable",
          reason: "busy",
          retryAfterMs: 1000,
          pool: "docx-light",
        }),
      );
    }
    const turn = await gate.acquire(priority, signal, queueWaitLimitMs);
    if (Result.isError(turn)) {
      recordCallOutcome(
        op,
        turn.error.reason === "aborted" ? "cancelled" : "busy",
        performance.now() - startedAt,
      );
      return turn;
    }
    const releaseTurn = turn.value;

    try {
      const budget = remainingInteractiveWorkTimeoutMs({
        baseTimeoutMs,
        interactiveDeadlineAt,
        op,
        startedAt,
        recordOutcome: recordCallOutcome,
      });
      if (Result.isError(budget)) {
        return budget;
      }
      const { effectiveTimeoutMs, deadlineShortened } = budget.value;
      return await executeOnWorker({
        state,
        lifecycle,
        softRecycleRssBytes,
        recordOutcome: recordCallOutcome,
        op,
        bytes,
        options,
        signal,
        effectiveTimeoutMs,
        deadlineShortened,
        startedAt,
        nowMs,
      });
    } finally {
      releaseTurn();
      if (!gate.isHeld()) {
        notifyIdleChildAvailable();
      }
    }
  };

  const verifySafeToOpen = createOpenCheckVerifier({
    execute,
    openCheckCache,
    openCheckCacheMaxEntries,
    openCheckTimeoutTtlMs,
    parserVersion,
    timeoutMs,
    nowMs,
  });

  return {
    execute,
    verifySafeToOpen,
    nowMonotonicMs: () => performance.now(),
    stats: () => ({
      outcomes: Object.fromEntries(
        [...outcomeCounts.entries()].map(([op, counts]) => [op, { ...counts }]),
      ),
      cacheSize: openCheckCache.size,
      workerAlive: state.current !== null && !state.current.disposed,
    }),
    shutdown: (): void => {
      unregisterEvictor();
      lifecycle.disposeManaged(state.current);
    },
  };
};

let defaultHost: ReturnType<typeof createDocxLightWorkerHost> | undefined;

export const getDocxLightWorkerHost = () => {
  defaultHost ??= createDocxLightWorkerHost();
  return defaultHost;
};
