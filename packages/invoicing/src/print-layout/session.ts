import { Result, TaggedError } from "better-result";
import type { Subprocess } from "bun";

import type { TypstOutputFormat } from "./compiler";
import { TYPST_MEMORY_SIGNAL } from "./protocol";
import type {
  TypstInputFiles,
  TypstWorkerReply,
  TypstWorkerRequest,
} from "./protocol";

const MIB = 1024 * 1024;

/**
 * Bounds for one render. A user-edited template is untrusted code: the
 * compiler has no file system or network, and these limits bound the time,
 * memory and output it can spend.
 */
export type TypstRenderLimits = {
  /** Wall clock for one compile; the renderer process is killed when it runs over. */
  timeoutMs: number;
  /** RSS growth of the renderer process over its idle size that kills it. */
  maxMemoryGrowthBytes: number;
  maxOutputBytes: number;
  maxTemplateBytes: number;
  maxInputBytes: number;
  /**
   * WASM linear memory never shrinks, so a renderer that grew past this after
   * a successful render is replaced before the next one.
   */
  retireAboveMemoryBytes: number;
};

export const TYPST_RENDER_LIMITS = {
  timeoutMs: 10_000,
  maxMemoryGrowthBytes: 512 * MIB,
  maxOutputBytes: 20 * MIB,
  maxTemplateBytes: 256 * 1024,
  maxInputBytes: 2 * MIB,
  retireAboveMemoryBytes: 256 * MIB,
} as const satisfies TypstRenderLimits;

const START_TIMEOUT_MS = 30_000;
/** The end of the renderer's stderr kept for a start or crash diagnosis. */
const STDERR_TAIL_BYTES = 4096;

export type TypstSessionOptions = {
  /**
   * An idle renderer process exits after this long, so a server that renders
   * an invoice only at issue time holds no renderer between issues.
   */
  idleExitMs: number;
};

export const TYPST_SESSION_OPTIONS = {
  idleExitMs: 60_000,
} as const satisfies TypstSessionOptions;

type TypstRenderRejection =
  | "template-too-large"
  | "input-too-large"
  | "diagnostics"
  | "output-too-large"
  | "timeout"
  | "memory"
  | "crashed";

/**
 * How a renderer process ended without answering: before it reported ready
 * (`start`) or while a render waited on it (`render`). Neither code nor
 * signal means it never reported ready within the start timeout.
 */
export type TypstRendererExit = {
  stage: "start" | "render";
  exitCode: Subprocess["exitCode"];
  /** As Bun reports it; the log token spells it as `SubprocessError` does. */
  signalCode: Subprocess["signalCode"];
};

/** A bounded token for logs: `start_exit_1`, `render_SIGSEGV`, `start_timeout`. */
export const typstRendererExitCode = ({
  stage,
  exitCode,
  signalCode,
}: TypstRendererExit) => {
  if (signalCode !== null) {
    return `${stage}_${String(signalCode)}`;
  }
  return exitCode === null
    ? `${stage}_timeout`
    : `${stage}_exit_${String(exitCode)}`;
};

/**
 * The renderer process ended without answering. Its `code` is the exit
 * token, which request logs carry as the cause code; the message holds the
 * diagnostics and stderr tail, which never leave the process.
 */
export class TypstRendererExitError extends TaggedError(
  "TypstRendererExitError",
)<{
  message: string;
  code: string;
}> {}

export type TypstRenderOutcome =
  | {
      status: "rendered";
      bytes: Uint8Array;
      compileMs: number;
      memoryBytes: number;
      peakRssBytes: number;
    }
  | {
      status: "rejected";
      reason: TypstRenderRejection;
      diagnostics: string[];
      /** Set when the renderer process ended without answering. */
      exit?: TypstRendererExit;
    };

export type TypstRenderRequest = {
  template: string;
  inputs: Record<string, string>;
  files: TypstInputFiles;
  format: TypstOutputFormat;
};

export type TypstSession = {
  render: (request: TypstRenderRequest) => Promise<TypstRenderOutcome>;
  close: () => Promise<void>;
  /** Renderer processes started and exited so far; equal when none runs. */
  renderers: () => { started: number; exited: number; pid: number | null };
};

type RendererStart =
  | { status: "ready" }
  | { status: "failed"; exit: TypstRendererExit; diagnostics: string[] };

type Renderer = {
  process: Subprocess;
  ready: Promise<RendererStart>;
  /** The end of what the process wrote to stderr; whole once it exited. */
  stderrTail: Promise<string>;
  /** Receives the renderer's replies after it reported ready. */
  listen: (listener: ((reply: TypstWorkerReply) => void) | null) => void;
  /** Resolves after the process exited and every exit callback ran. */
  gone: Promise<void>;
  /** True once the process exited, whether or not a render was running. */
  isGone: () => boolean;
  /** Called once if the process exits while a render waits on it. */
  watchExit: (listener: (() => void) | null) => void;
};

/**
 * A pipe a grandchild inherited can outlive the renderer; its tail is
 * diagnosis, so an exit is reported without it after this long.
 */
const STDERR_CLOSE_WAIT_MS = 1000;

const exitDiagnostics = async (
  stderrTail: Promise<string>,
  summary: string,
) => {
  let timer: Timer | undefined;
  const stderr = await Promise.race([
    stderrTail,
    new Promise<string>((resolve) => {
      timer = setTimeout(() => {
        resolve("");
      }, STDERR_CLOSE_WAIT_MS);
    }),
  ]);
  clearTimeout(timer);
  return stderr === "" ? [summary] : [summary, `stderr: ${stderr}`];
};

const isReply = (value: unknown): value is TypstWorkerReply =>
  typeof value === "object" &&
  value !== null &&
  "type" in value &&
  (value.type === "ready" ||
    value.type === "rendered" ||
    value.type === "failed");

type SessionHost = {
  launch: (options: {
    maxMemoryGrowthBytes: number;
    ipc: (message: unknown) => void;
    onExit: () => void;
  }) => Subprocess<"ignore", "ignore", "pipe">;
  drainStreamTail: (
    stream: ReadableStream<Uint8Array>,
    maxBytes: number,
  ) => Promise<string>;
};

type RendererOptions = {
  host: SessionHost;
  limits: TypstRenderLimits;
  onExit: () => void;
};

const startRenderer = ({
  host: { launch, drainStreamTail },
  limits,
  onExit,
}: RendererOptions): Renderer | null => {
  let listener: ((reply: TypstWorkerReply) => void) | null = null;
  let exitListener: (() => void) | null = null;
  let resolveReady: (ready: boolean) => void = () => undefined;
  const reported = new Promise<boolean>((resolve) => {
    resolveReady = resolve;
  });
  const timer = setTimeout(() => {
    resolveReady(false);
  }, START_TIMEOUT_MS);
  let exited = false;
  let markGone: () => void = () => undefined;
  const gone = new Promise<void>((resolve) => {
    markGone = resolve;
  });
  const markReady = (value: boolean) => {
    clearTimeout(timer);
    resolveReady(value);
  };
  const started = Result.try(() =>
    launch({
      maxMemoryGrowthBytes: limits.maxMemoryGrowthBytes,
      ipc: (message: unknown) => {
        if (!isReply(message)) {
          return;
        }
        if (message.type === "ready") {
          markReady(true);
          return;
        }
        listener?.(message);
      },
      onExit: () => {
        exited = true;
        markReady(false);
        onExit();
        exitListener?.();
        markGone();
      },
    }),
  );
  // A synchronous launch failure has no child, IPC channel or exit code.
  if (started.isErr()) {
    markReady(false);
    return null;
  }
  const child = started.value;
  // Never rejects: a stream error leaves the diagnosis without a tail.
  const stderrTail = Result.tryPromise(
    async () => await drainStreamTail(child.stderr, STDERR_TAIL_BYTES),
  ).then((tail) => (tail.isOk() ? tail.value : ""));
  const ready = reported.then(async (value): Promise<RendererStart> => {
    if (value) {
      return { status: "ready" };
    }
    if (!exited) {
      return {
        status: "failed",
        exit: { stage: "start", exitCode: null, signalCode: null },
        diagnostics: [
          `The Typst renderer did not report ready within ${String(START_TIMEOUT_MS)} ms`,
        ],
      };
    }
    const exit: TypstRendererExit = {
      stage: "start",
      exitCode: child.exitCode,
      signalCode: child.signalCode,
    };
    return {
      status: "failed",
      exit,
      diagnostics: await exitDiagnostics(
        stderrTail,
        `The Typst renderer exited before it was ready (${typstRendererExitCode(exit)})`,
      ),
    };
  });
  return {
    process: child,
    ready,
    stderrTail,
    gone,
    isGone: () => exited,
    listen: (next) => {
      listener = next;
    },
    watchExit: (next) => {
      exitListener = next;
    },
  };
};

/**
 * The outcome of a render whose renderer exited before answering. The stderr
 * tail is whole only once the pipe closed, which `exitDiagnostics` waits for
 * within STDERR_CLOSE_WAIT_MS.
 */
const renderExitOutcome = async (
  renderer: Renderer,
  limits: TypstRenderLimits,
): Promise<TypstRenderOutcome> => {
  const exit: TypstRendererExit = {
    stage: "render",
    exitCode: renderer.process.exitCode,
    signalCode: renderer.process.signalCode,
  };
  if (exit.signalCode === TYPST_MEMORY_SIGNAL) {
    return {
      status: "rejected",
      reason: "memory",
      diagnostics: [
        `Render grew memory past ${String(limits.maxMemoryGrowthBytes)} bytes`,
      ],
      exit,
    };
  }
  return {
    status: "rejected",
    reason: "crashed",
    diagnostics: await exitDiagnostics(
      renderer.stderrTail,
      `The Typst renderer exited (${typstRendererExitCode(exit)})`,
    ),
    exit,
  };
};

type RenderAttempt = (TypstRenderOutcome & { memoryBytes?: number }) | "unsent";

type DispatchOptions = {
  current: Renderer;
  request: TypstRenderRequest;
  id: number;
  limits: TypstRenderLimits;
};

const dispatchRender = async ({
  current,
  request,
  id,
  limits,
}: DispatchOptions): Promise<RenderAttempt> =>
  await new Promise((resolve) => {
    const state: {
      settled: boolean;
      timer?: Timer;
      /**
       * Settles a render whose renderer exited, once its stderr closed. It
       * never rejects (the tail is read into a Result) and is held here
       * rather than handed to `detached`, which would load the API's
       * environment into every caller of the renderer session.
       */
      exited?: Promise<void>;
    } = { settled: false };
    const finish = (value: RenderAttempt) => {
      if (state.settled) {
        return;
      }
      state.settled = true;
      clearTimeout(state.timer);
      current.listen(null);
      current.watchExit(null);
      resolve(value);
    };
    state.timer = setTimeout(() => {
      finish({
        status: "rejected",
        reason: "timeout",
        diagnostics: [`Render exceeded ${String(limits.timeoutMs)} ms`],
      });
    }, limits.timeoutMs);
    current.listen((reply) => {
      if (reply.type === "rendered" && reply.id === id) {
        finish({
          status: "rendered",
          bytes: reply.bytes,
          compileMs: reply.compileMs,
          memoryBytes: reply.memoryBytes,
          peakRssBytes: reply.peakRssBytes,
        });
      } else if (reply.type === "failed" && reply.id === id) {
        finish({
          status: "rejected",
          reason: reply.reason,
          diagnostics: reply.diagnostics,
          memoryBytes: reply.memoryBytes,
        });
      }
    });
    current.watchExit(() => {
      // The renderer already ended this render: waiting for its stderr
      // (bounded by STDERR_CLOSE_WAIT_MS) must not turn the exit into a
      // timeout.
      clearTimeout(state.timer);
      state.exited = (async () => {
        finish(await renderExitOutcome(current, limits));
      })();
    });
    if (current.isGone()) {
      // Exited between acquiring it and sending: its exit callback already
      // ran, so nothing else would settle this render.
      finish("unsent");
      return;
    }
    const sent = Result.try(() => {
      current.process.send({
        id,
        ...request,
        maxOutputBytes: limits.maxOutputBytes,
      } satisfies TypstWorkerRequest);
    });
    if (sent.isErr()) {
      finish("unsent");
    }
  });

const byteLength = (value: string) => Buffer.byteLength(value, "utf-8");

/**
 * One renderer process reused across renders (warm), replaced after any limit
 * breach, crash or excessive memory growth. Renders run one at a time.
 */
export const createInvoicePrintSession = ({
  host,
  limits = TYPST_RENDER_LIMITS,
  options = TYPST_SESSION_OPTIONS,
}: {
  host: SessionHost;
  limits?: TypstRenderLimits | undefined;
  options?: TypstSessionOptions | undefined;
}): TypstSession => {
  let live: Renderer | null = null;
  let idleTimer: Timer | undefined;
  let nextId = 0;
  let queue: Promise<unknown> = Promise.resolve();
  const counts = { started: 0, exited: 0 };

  const retire = async () => {
    const current = live;
    live = null;
    if (current !== null) {
      current.process.kill("SIGKILL");
      // Resolves once the process is gone, so a killed render has stopped
      // running before the caller sees its outcome.
      await current.gone;
    }
  };

  /** The live renderer, replacing one that exited since its last render. */
  const acquire = async () => {
    if (live?.isGone() === true) {
      live = null;
    }
    if (live === null) {
      live = startRenderer({
        host,
        limits,
        onExit: () => {
          counts.exited += 1;
        },
      });
      if (live === null) {
        return { status: "unstarted" } as const;
      }
      counts.started += 1;
    }
    const current = live;
    const start = await current.ready;
    return start.status === "ready"
      ? ({ status: "ready", current } as const)
      : start;
  };

  const attempt = async (
    request: TypstRenderRequest,
  ): Promise<RenderAttempt> => {
    const acquired = await acquire();
    if (acquired.status === "unstarted") {
      return {
        status: "rejected",
        reason: "crashed",
        diagnostics: ["The Typst renderer could not be started"],
      };
    }
    if (acquired.status === "failed") {
      await retire();
      return {
        status: "rejected",
        reason: "crashed",
        diagnostics: acquired.diagnostics,
        exit: acquired.exit,
      };
    }
    const { current } = acquired;
    nextId += 1;
    return await dispatchRender({ current, request, id: nextId, limits });
  };

  const run = async (
    request: TypstRenderRequest,
  ): Promise<TypstRenderOutcome> => {
    if (byteLength(request.template) > limits.maxTemplateBytes) {
      return {
        status: "rejected",
        reason: "template-too-large",
        diagnostics: [
          `Template exceeds ${String(limits.maxTemplateBytes)} bytes`,
        ],
      };
    }
    const inputBytes =
      Object.entries(request.inputs).reduce(
        (total, [key, value]) => total + byteLength(key) + byteLength(value),
        0,
      ) +
      Object.values(request.files).reduce(
        (total, file) => total + file.byteLength,
        0,
      );
    if (inputBytes > limits.maxInputBytes) {
      return {
        status: "rejected",
        reason: "input-too-large",
        diagnostics: [`Inputs exceed ${String(limits.maxInputBytes)} bytes`],
      };
    }
    let outcome = await attempt(request);
    if (outcome === "unsent") {
      // The IPC channel closed before the request reached the renderer, so
      // nothing of it ran: one retry on a fresh process is safe. A renderer
      // that exits after receiving a request is reported as "crashed" and is
      // not retried, because the template itself may be what crashed it.
      await retire();
      outcome = await attempt(request);
    }
    if (outcome === "unsent") {
      await retire();
      return {
        status: "rejected",
        reason: "crashed",
        diagnostics: ["The Typst renderer could not receive the request"],
      };
    }
    const keep =
      (outcome.status === "rendered" ||
        outcome.reason === "diagnostics" ||
        outcome.reason === "output-too-large") &&
      (outcome.memoryBytes ?? 0) <= limits.retireAboveMemoryBytes;
    if (!keep) {
      await retire();
    }
    return outcome;
  };

  const scheduleIdleExit = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      queue = queue.then(async () => retire());
    }, options.idleExitMs);
    idleTimer.unref();
  };

  return {
    render: async (request) => {
      clearTimeout(idleTimer);
      const next = queue.then(async () => {
        const outcome = await run(request);
        scheduleIdleExit();
        return outcome;
      });
      // Keep the queue alive whatever this render's outcome; the caller
      // receives the rejection through `next`.
      queue = Promise.allSettled([next]).then(() => undefined);
      return next;
    },
    close: async () => {
      clearTimeout(idleTimer);
      await queue;
      await retire();
    },
    renderers: () => ({ ...counts, pid: live?.process.pid ?? null }),
  };
};
