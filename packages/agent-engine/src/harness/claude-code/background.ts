import { panic, Result } from "better-result";
import * as v from "valibot";

import type { HarnessLiveSession } from "../adapter";
import type { HarnessSessionId, HarnessSessionLoss } from "../events";
import {
  BackgroundTasks,
  keepLiveSession,
  type KeptSession,
} from "../live-session";
import {
  type Detached,
  type HarnessTurnBackground,
  settlesWithin,
} from "../turn-lifecycle";
import type { ClaudeCliClient, ClaudeCliHandlers } from "./cli-client";
import {
  BackgroundTasksChangedSchema,
  CLAUDE_BACKGROUND_COMMAND_TASK,
  SessionWritesLostSchema,
} from "./protocol";

/**
 * Claude Code's background work, across the turns one CLI process hosts.
 *
 * A Bash command the agent runs in the background is a task of the CLI
 * process: the next turn reads its output or stops it by its task id, and the
 * CLI reports the whole set of live tasks (`background_tasks_changed`) each
 * time it changes. Tasks live in the process and end with it, so a turn that
 * completes with a command running keeps the process (`keepLiveSession`) and
 * the chat's next turn is the next user message on its stdin. Background
 * sub-agents are not kept: they would go on working with nobody to see it,
 * so they are stopped when the turn ends. `stop_task` ends each task before
 * the process closes.
 *
 * When a background task ends the CLI may open a turn of its own to report
 * it. Between stella's turns nobody reads that turn, so it is interrupted;
 * the report stays in the session for the next turn.
 */

/** The live sessions this adapter made, to continue a turn in. */
const KEPT = new WeakMap<HarnessLiveSession, ClaudeProcess>();

/**
 * Sessions whose process said it could not save their transcript: what the
 * CLI keeps of them on disk lacks their latest turns. A process holds its
 * session's whole conversation while it runs, so only a later process,
 * which would read it from disk, must not resume one.
 *
 * The turn the process ran reports the loss (`HarnessTurn.sessionLost`), and
 * the API keeps it with the run, so a later turn on any sidecar starts fresh.
 * This set covers what the run cannot report: a process kept for background
 * work that says so only as it ends, after its run finished, while the next
 * turn of this sidecar was already asked to resume it. Kept for the life of
 * the sidecar, whose adapters come and go with each run.
 */
const UNSAVED_SESSIONS = new Set<HarnessSessionId>();

/** Whether a process said it could not save `sessionId`'s transcript. */
export const isSessionUnsaved = (sessionId: HarnessSessionId) =>
  UNSAVED_SESSIONS.has(sessionId);

/** What the CLI writes when it opens a turn of its own between turns. */
const OWN_TURN_OUTPUT: ReadonlySet<string> = new Set([
  "assistant",
  "stream_event",
]);

const IGNORED: ClaudeCliHandlers = {
  message: () => undefined,
  controlRequest: () => undefined,
  controlCancel: () => undefined,
  violation: () => undefined,
  exit: () => undefined,
};

/**
 * One CLI process across the turns it hosts. Its messages go to the turn
 * that holds it. Between turns, while it is kept for work a turn left in the
 * background, a turn the CLI opens itself is interrupted and its requests
 * are refused.
 */
export class ClaudeProcess {
  readonly background = new BackgroundTasks();
  private target: ClaudeCliHandlers = IGNORED;
  private attached: ClaudeCliClient | null = null;
  /** Live background task ids to their kind, as the CLI last listed them. */
  private tasks: ReadonlyMap<string, string> = new Map();
  private kept: KeptSession | null = null;
  /**
   * An own turn of the CLI being interrupted: settles with its result.
   * `null` while none runs.
   */
  private ownTurnEnded: PromiseWithResolvers<undefined> | null = null;
  private readonly gracePeriodMs: number;
  private readonly detached: Detached;
  /** The session the process was started for; every turn it hosts is in it. */
  private readonly sessionId: HarnessSessionId;
  /** Why the session cannot be resumed, once the process said so. */
  private lost: HarnessSessionLoss | null = null;

  constructor(options: {
    gracePeriodMs: number;
    detached: Detached;
    sessionId: HarnessSessionId;
  }) {
    this.gracePeriodMs = options.gracePeriodMs;
    this.detached = options.detached;
    this.sessionId = options.sessionId;
  }

  /** Why the process's session cannot be resumed; `null` while nothing says so. */
  get sessionLost(): HarnessSessionLoss | null {
    return this.lost;
  }

  /** The process that keeps `session`, if this adapter made it. */
  static of(session: HarnessLiveSession): ClaudeProcess | undefined {
    return KEPT.get(session);
  }

  /** The handlers the process is started with. */
  readonly handlers: ClaudeCliHandlers = {
    message: (type, raw) => {
      this.observe(type, raw);
      this.target.message(type, raw);
    },
    controlRequest: (requestId, subtype, request) => {
      this.target.controlRequest(requestId, subtype, request);
    },
    controlCancel: (requestId) => {
      this.target.controlCancel(requestId);
    },
    violation: (message) => {
      this.target.violation(message);
    },
    exit: (exit) => {
      this.target.exit(exit);
    },
  };

  /** The started process; set once, right after it started. */
  attach(client: ClaudeCliClient) {
    this.attached = client;
  }

  get client(): ClaudeCliClient {
    return (
      this.attached ?? panic("Claude Code process: used before it was attached")
    );
  }

  /** Hand the process's messages to the turn that holds it now. */
  route(handlers: ClaudeCliHandlers) {
    this.target = handlers;
  }

  /** The turn's end: keep the process for its background work, or end it. */
  turnBackground(): HarnessTurnBackground<ClaudeCliClient> {
    return {
      keep: async (client) => this.keep(client),
      stopBackground: async (client) => this.stopAll(client),
    };
  }

  /** Ends every background task the CLI lists. */
  async stopAll(client: ClaudeCliClient) {
    await this.stop(client, this.tasks.keys());
  }

  /**
   * The next turn takes the process `session` keeps; `false` once that
   * session is ending or ended. A turn the CLI opened itself is let end
   * first, so its result never reaches the next turn; one that does not end
   * within the grace period leaves the process to be ended instead.
   */
  async take(session: HarnessLiveSession): Promise<boolean> {
    const ownTurn = this.ownTurnEnded;
    if (
      ownTurn !== null &&
      !(await settlesWithin(ownTurn.promise, this.gracePeriodMs))
    ) {
      return false;
    }
    const kept = this.kept;
    if (
      this.ownTurnEnded !== null ||
      kept?.session !== session ||
      !kept.take()
    ) {
      return false;
    }
    this.kept = null;
    return true;
  }

  /**
   * Ends each of `taskIds`; whether the CLI confirmed every stop. A task
   * that ended meanwhile is refused, which changes nothing when the process
   * closes anyway: its tree ends with it.
   */
  async stop(
    client: ClaudeCliClient,
    taskIds: Iterable<string>,
  ): Promise<boolean> {
    const stopped = await Promise.all(
      [...taskIds].map(async (taskId) =>
        Result.isOk(await client.request("stop_task", { task_id: taskId })),
      ),
    );
    return stopped.every(Boolean);
  }

  private commands() {
    return [...this.tasks.values()].filter(
      (kind) => kind === CLAUDE_BACKGROUND_COMMAND_TASK,
    ).length;
  }

  private async keep(
    client: ClaudeCliClient,
  ): Promise<HarnessLiveSession | null> {
    if (this.commands() === 0) {
      return null;
    }
    // Between turns from here on, before the first wait: a turn the CLI
    // opens itself while its sub-agents stop is tracked and interrupted, and
    // never reaches the completed turn.
    this.ownTurnEnded = null;
    this.route(this.betweenTurns(client));
    const stopping = this.stop(
      client,
      [...this.tasks].flatMap(([taskId, kind]) =>
        kind === CLAUDE_BACKGROUND_COMMAND_TASK ? [] : [taskId],
      ),
    );
    // A sub-agent that did not stop would go on working unseen: then the
    // process is not kept, and its shutdown ends everything.
    if (
      !(await settlesWithin(stopping, this.gracePeriodMs)) ||
      !(await stopping)
    ) {
      return null;
    }
    const kept = keepLiveSession({
      harness: "claude-code",
      sessionId: this.sessionId,
      process: client,
      background: this.background,
      gracePeriodMs: this.gracePeriodMs,
      stopBackground: async () => this.stopAll(client),
      sessionLost: () => this.lost,
      detached: this.detached,
    });
    this.kept = kept;
    KEPT.set(kept.session, this);
    return kept.session;
  }

  /**
   * The process's messages between stella's turns: a turn the CLI opens
   * itself is interrupted, and its requests are refused.
   */
  private betweenTurns(client: ClaudeCliClient): ClaudeCliHandlers {
    return {
      message: (type) => {
        this.ownTurn(client, type);
      },
      controlRequest: (requestId, subtype) => {
        client.respondError(
          requestId,
          `No turn is running to answer ${subtype}.`,
        );
      },
      controlCancel: () => undefined,
      // A process that breaks the protocol between turns is not kept.
      violation: () => {
        const kept = this.kept;
        if (kept !== null) {
          this.detached(kept.session.end(), "claude-live.violation");
        }
      },
      exit: () => undefined,
    };
  }

  /** A turn the CLI opened itself between stella's turns is interrupted. */
  private ownTurn(client: ClaudeCliClient, type: string) {
    if (type === "result") {
      this.ownTurnEnded?.resolve(undefined);
      this.ownTurnEnded = null;
      return;
    }
    if (!OWN_TURN_OUTPUT.has(type) || this.ownTurnEnded !== null) {
      return;
    }
    this.ownTurnEnded = Promise.withResolvers<undefined>();
    this.detached(
      settlesWithin(client.request("interrupt"), this.gracePeriodMs),
      "claude-live.interrupt",
    );
  }

  /**
   * The CLI lists its live background tasks whenever the set changes, and
   * says when it could not save the session, which may be after the last
   * turn ended or as the process exits.
   */
  private observe(type: string, raw: unknown) {
    if (type !== "system") {
      return;
    }
    if (v.is(SessionWritesLostSchema, raw)) {
      this.lost = "session_not_saved";
      UNSAVED_SESSIONS.add(this.sessionId);
      return;
    }
    const parsed = v.safeParse(BackgroundTasksChangedSchema, raw);
    if (!parsed.success) {
      return;
    }
    this.tasks = new Map(
      parsed.output.tasks.map((task) => [task.task_id, task.task_type]),
    );
    this.background.set(this.commands());
  }
}
