import { Result, TaggedError } from "better-result";
import * as v from "valibot";

import type { ProtocolLog } from "../../protocol-log";
import {
  type HarnessProcessDeadlines,
  startHarnessProcess,
} from "../harness-process";
import type { HarnessSpawnError } from "../process-tree";
import type { Detached, HarnessExit } from "../turn-lifecycle";
import {
  type CodexClientNotificationMethod,
  type CodexClientRequestCall,
  type CodexClientRequestMethod,
  type CodexRequestId,
  JsonRpcMessageSchema,
} from "./protocol";

/**
 * JSON-RPC over the stdio of one `codex app-server` process: one JSON object
 * per line in each direction. The shared harness process owns the process
 * and bounds every wait on it; this client correlates JSON-RPC ids.
 */

class AppServerRequestError extends TaggedError("AppServerRequestError")<{
  reason: "rejected" | "closed" | "timed_out";
  admission: "queue_full" | "unknown";
  code: number | null;
  message: string;
}> {}

const QUEUE_FULL_CODE = -32_001;
const QUEUE_FULL_MESSAGE = "Server overloaded; retry later.";
const QUEUE_RETRY_DELAYS_MS = [100, 300];

export type AppServerHandlers = {
  notification: (method: string, params: unknown) => void;
  request: (id: CodexRequestId, method: string, params: unknown) => void;
  /** The peer wrote something that is not a protocol message. */
  violation: (message: string) => void;
  exit: (exit: HarnessExit) => void;
};

export type AppServerLaunch = {
  executable: string;
  args: readonly string[];
};

type StartAppServerOptions = {
  launch: AppServerLaunch;
  protocolLog: ProtocolLog;
  detached: Detached;
  deadlines: HarnessProcessDeadlines;
  cwd: string;
  env: Readonly<Record<string, string>>;
  handlers: AppServerHandlers;
};

/** A request's answer as the server wrote it. */
type AppServerAnswer = Result<unknown, AppServerRequestError>;

/**
 * Startup requests, which wait on the startup deadline: initialize covers
 * the CLI's first launch (an antivirus scan, a busy computer); starting,
 * resuming or forking a thread waits for its MCP servers, stella's among
 * them.
 */
const STARTUP_REQUESTS: ReadonlySet<CodexClientRequestMethod> = new Set([
  "initialize",
  "thread/start",
  "thread/resume",
  "thread/fork",
]);

export type AppServerClient = {
  /**
   * Sends a request and settles with its answer. `onAnswer` sees the
   * server's answer as it is read, before any message written after it is
   * dispatched; an awaited result only arrives after them.
   */
  request: (
    ...call: CodexClientRequestCall<(answer: AppServerAnswer) => void>
  ) => Promise<AppServerAnswer>;
  /**
   * As `request`, for a start its caller may give up: one the full queue
   * refused is sent again only while `wanted` holds.
   */
  requestWhile: (
    wanted: () => boolean,
    ...call: CodexClientRequestCall<(answer: AppServerAnswer) => void>
  ) => Promise<AppServerAnswer>;
  notify: (method: CodexClientNotificationMethod, params?: unknown) => void;
  respond: (id: CodexRequestId, result: unknown) => void;
  respondError: (id: CodexRequestId, code: number, message: string) => void;
  /** The server process's id. */
  pid: number;
  /** Settles when the process has exited, however that happened. */
  exited: Promise<HarnessExit>;
  /** A request went unanswered past its deadline, which ended the server. */
  missedDeadline: () => boolean;
  /** Ends stdin, which asks the server to flush its state and exit. */
  closeInput: () => void;
  /** SIGTERM, then SIGKILL once the termination deadline passes. */
  kill: () => Promise<HarnessExit>;
};

export const startAppServer = ({
  launch,
  protocolLog,
  detached,
  deadlines,
  cwd,
  env,
  handlers,
}: StartAppServerOptions): Result<AppServerClient, HarnessSpawnError> => {
  const state = { nextId: 1, stopping: false };
  const answerHooks = new Map<
    CodexRequestId,
    (answer: AppServerAnswer) => void
  >();

  const dispatch = (value: unknown) => {
    const parsed = v.safeParse(JsonRpcMessageSchema, value);
    if (!parsed.success) {
      handlers.violation("The harness wrote a message that is not JSON-RPC.");
      return;
    }
    const message = parsed.output;
    if ("method" in message && "id" in message) {
      handlers.request(message.id, message.method, message.params);
      return;
    }
    if ("method" in message) {
      handlers.notification(message.method, message.params);
      return;
    }
    const answer: AppServerAnswer =
      "error" in message
        ? Result.err(
            new AppServerRequestError({
              reason: "rejected",
              // Only this exact refusal means the request was never enqueued.
              admission:
                message.error.code === QUEUE_FULL_CODE &&
                message.error.message === QUEUE_FULL_MESSAGE &&
                !("data" in message.error)
                  ? "queue_full"
                  : "unknown",
              code: message.error.code,
              message: message.error.message,
            }),
          )
        : Result.ok(message.result);
    const hook = answerHooks.get(message.id);
    answerHooks.delete(message.id);
    hook?.(answer);
    const answered = server.settle(message.id, answer);
    if (!answered) {
      handlers.violation("The harness answered a request that was not sent.");
    }
  };

  const started = startHarnessProcess<CodexRequestId, AppServerRequestError>({
    command: [launch.executable, ...launch.args],
    cwd,
    env,
    detached,
    deadlines,
    name: "codex-app-server",
    protocol: { channel: "codex", log: protocolLog },
    unanswered: (reason, message) =>
      new AppServerRequestError({
        reason,
        admission: "unknown",
        code: null,
        message,
      }),
    message: dispatch,
    violation: handlers.violation,
    exit: (exit) => {
      state.stopping = true;
      handlers.exit(exit);
    },
  });
  if (Result.isError(started)) {
    return started;
  }
  const server = started.value;

  const send: AppServerClient["request"] = async (...call) => {
    const [method, params, onAnswer] = call;
    const id = state.nextId;
    state.nextId += 1;
    if (onAnswer !== undefined) {
      answerHooks.set(id, onAnswer);
    }
    const answer = await server.request(
      id,
      method,
      { id, method, params },
      STARTUP_REQUESTS.has(method) ? deadlines.startupRequestMs : undefined,
    );
    // Unanswered (timed out, closed): the hook hears it here instead.
    if (answerHooks.delete(id)) {
      onAnswer?.(answer);
    }
    return answer;
  };

  const requestWhile: AppServerClient["requestWhile"] = async (
    wanted,
    ...call
  ) => {
    let answer = await send(...call);
    const [method, , onAnswer] = call;
    // A steer or interrupt can lose its target during backoff. An answer
    // hook has already observed the rejection in wire order.
    if (
      onAnswer !== undefined ||
      !(
        STARTUP_REQUESTS.has(method) ||
        method === "turn/start" ||
        method === "account/read"
      )
    ) {
      return answer;
    }
    for (const delay of QUEUE_RETRY_DELAYS_MS) {
      if (Result.isOk(answer) || answer.error.admission !== "queue_full") {
        break;
      }
      await Bun.sleep(delay);
      if (state.stopping || server.missedDeadline() || !wanted()) {
        break;
      }
      answer = await send(...call);
    }
    return answer;
  };

  return Result.ok({
    pid: server.pid,
    request: async (...call) => await requestWhile(() => true, ...call),
    requestWhile,
    notify: (method, params) => {
      server.write(params === undefined ? { method } : { method, params });
    },
    respond: (id, result) => {
      server.write({ id, result });
    },
    respondError: (id, code, message) => {
      server.write({ id, error: { code, message } });
    },
    exited: server.exited,
    missedDeadline: server.missedDeadline,
    closeInput: () => {
      state.stopping = true;
      server.closeInput();
    },
    kill: async () => {
      state.stopping = true;
      return await server.kill();
    },
  });
};
