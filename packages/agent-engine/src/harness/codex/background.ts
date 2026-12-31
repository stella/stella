import { panic, Result, TaggedError } from "better-result";
import * as v from "valibot";

import type { ChatLocalRunWebSearchOf } from "@stll/api-contract/chat-run-target";
import type { DetachedRejectionSink } from "@stll/errors";

import type { HarnessLiveSession } from "../adapter";
import { harnessSessionId } from "../events";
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
import type { AppServerClient, AppServerHandlers } from "./app-server-client";
import {
  type CodexPermissionsAsked,
  keepsPermissions,
} from "./permissions-in-effect";
import {
  BackgroundTerminalsListResponseSchema,
  CODEX_AGENT_STATES,
  CODEX_CURRENT_TURN,
  CODEX_NOTIFICATIONS,
  CODEX_SPAWN_AGENT_TOOL,
  CODEX_SPAWNED_ACTIVITY,
  type CodexItem,
  CodexItemSchema,
  type CodexReportedPermissions,
  type CodexTurnStatus,
  METHOD_NOT_FOUND,
} from "./protocol";

/**
 * Codex's background work, across the turns one app-server process hosts.
 *
 * A command the agent leaves running (`exec_command` past its yield time) is a
 * background terminal of the thread: the app-server keeps it, the next turn
 * reads or writes it by its session id, and its `commandExecution` item
 * completes once the command exits, after the turn if need be. Terminals live
 * in the app-server process and end with it, so a turn that completes with
 * one running keeps the process (`keepLiveSession`) and the chat's next turn
 * starts in it. `thread/backgroundTerminals/clean` ends them before the
 * process closes, whatever process group or session a terminal runs in.
 *
 * A subagent works on a thread of its own in the same process, and goes on
 * when the turn that spawned it completes, so a turn that leaves one at work
 * keeps the process too. How it ended is queued in the process for the
 * parent's next turn and starts none; Codex may not save the queue, so the
 * process then stays, with nothing running, until that turn takes it.
 *
 * Nobody reads a turn the parent starts itself between stella's turns (a
 * setting of the member's can make a subagent's report start one), so it is
 * interrupted. What a subagent asks for meanwhile is refused.
 */

/** Pages of background terminals read at most; each holds many. */
const MAX_TERMINAL_PAGES = 10;

/** The live sessions this adapter made, to continue a turn in. */
const KEPT = new WeakMap<HarnessLiveSession, CodexProcess>();

/**
 * Why the thread's background terminals could not be listed: the harness
 * has no such method (an older release, which keeps none past a turn), or
 * it failed to answer it, refused it otherwise or answered with a shape the
 * pinned protocol does not define.
 */
class CodexTerminalListError extends TaggedError("CodexTerminalListError")<{
  reason: "unsupported" | "failed";
  message: string;
}> {}

/** The item ids of the thread's background terminals. */
const listTerminals = async (
  client: AppServerClient,
  threadId: string,
): Promise<Result<ReadonlySet<string>, CodexTerminalListError>> => {
  const items = new Set<string>();
  let cursor: string | null = null;
  for (let page = 0; page < MAX_TERMINAL_PAGES; page += 1) {
    // await-in-loop: each page needs the previous page's cursor.
    const listed = await client.request(
      "thread/backgroundTerminals/list",
      cursor === null ? { threadId } : { threadId, cursor },
    );
    if (Result.isError(listed)) {
      return Result.err(
        new CodexTerminalListError({
          reason:
            listed.error.code === METHOD_NOT_FOUND ? "unsupported" : "failed",
          message: listed.error.message,
        }),
      );
    }
    const parsed = v.safeParse(
      BackgroundTerminalsListResponseSchema,
      listed.value,
    );
    if (!parsed.success) {
      return Result.err(
        new CodexTerminalListError({
          reason: "failed",
          message: "The harness listed its background terminals malformed.",
        }),
      );
    }
    for (const terminal of parsed.output.data) {
      items.add(terminal.itemId);
    }
    cursor = parsed.output.nextCursor;
    if (cursor === null) {
      break;
    }
  }
  return Result.ok(items);
};

/**
 * How a subagent stands, by its thread's turns: once one `ended`, its report
 * waits for the parent. Codex adds the reports queued when a response of the
 * parent's turn is complete (`offered`) to that turn's next request, so the
 * next response has `read` them. A turn's first request may leave them out.
 */
type SubagentStanding = "working" | "ended" | "offered" | "read";

const ItemNotificationSchema = v.object({ item: CodexItemSchema });

type SubagentItem = Extract<
  CodexItem,
  { type: "collabAgentToolCall" | "subAgentActivity" }
>;

/** An interrupted turn leaves no report for the parent. */
const standingAfter = (
  method: "turn/started" | "turn/completed",
  status: CodexTurnStatus,
): SubagentStanding => {
  if (method === "turn/started") {
    return "working";
  }
  return status === "interrupted" ? "read" : "ended";
};

const addressedAgents = (item: SubagentItem): readonly string[] =>
  item.type === "subAgentActivity"
    ? [item.agentThreadId]
    : item.receiverThreadIds;

/** The agents `item` says were started and are at work. */
const spawnedAgents = (item: SubagentItem): readonly string[] => {
  if (item.type === "subAgentActivity") {
    return item.kind === CODEX_SPAWNED_ACTIVITY ? [item.agentThreadId] : [];
  }
  return item.tool === CODEX_SPAWN_AGENT_TOOL && item.status === "completed"
    ? item.receiverThreadIds.filter(
        (agent) =>
          CODEX_AGENT_STATES.get(item.agentsStates[agent]?.status ?? "") ===
          "working",
      )
    : [];
};

/** Who the process's messages go to: a turn, or nobody between turns. */
export type CodexMessageHandlers = AppServerHandlers & {
  /** Codex no longer runs the session at the permissions asked for. */
  permissionsWidened: () => void;
};

const IGNORED: CodexMessageHandlers = {
  notification: () => undefined,
  request: () => undefined,
  violation: () => undefined,
  exit: () => undefined,
  permissionsWidened: () => undefined,
};

/**
 * What a turn of the process ran at. The model and a set effort carry over
 * to later turns through `turn/start`; the approval mode and the web search
 * are fixed with the thread.
 */
export type CodexProcessSettings = {
  model: string;
  effort: string | null;
  approvals: string;
  webSearch: ChatLocalRunWebSearchOf<"codex">;
  fileScope: string;
};

/**
 * One app-server process across the turns it hosts. Its messages go to the
 * turn that holds it. Between turns, while it is kept for work a turn left in
 * the background, requests are refused and notifications only keep count of
 * that work.
 */
export class CodexProcess {
  readonly background = new BackgroundTasks();
  /** The thread the process's turns run on, once it is open. */
  threadId: string | null = null;
  /** What its last turn ran at, for the next turn to switch from. */
  settings: CodexProcessSettings | null = null;
  private target: CodexMessageHandlers = IGNORED;
  /** What the thread was asked to run at; every turn of it is held to that. */
  private asked: CodexPermissionsAsked | null = null;
  /** What each thread last said it runs at, once its settings changed. */
  private readonly reported = new Map<string, CodexReportedPermissions>();
  /** A thread runs, or ran, at more than was asked: no turn starts on it. */
  private widened = false;
  private attached: AppServerClient | null = null;
  /** Item ids of the background terminals last listed. */
  private terminals: ReadonlySet<string> = new Set();
  /** Items that completed while a list was on its way; `null` otherwise. */
  private completedWhileListing: Set<string> | null = null;
  /**
   * Command items started and not completed, as the notifications report
   * them: the inventory when the harness fails to list its terminals.
   */
  private readonly runningCommands = new Set<string>();
  /** The threads a spawn started, or a later call to an agent addressed. */
  private readonly subagents = new Set<string>();
  /** Every thread but the main one that ran a turn or was spawned to. */
  private readonly standings = new Map<string, SubagentStanding>();
  /** The main thread's turn has shown some of a response of its model. */
  private responding = false;
  private kept: KeptSession | null = null;
  /**
   * A turn the main thread started itself between turns, being interrupted:
   * settles once it ended. `null` while none runs.
   */
  private ownTurn: {
    id: string;
    ended: PromiseWithResolvers<undefined>;
  } | null = null;
  private readonly gracePeriodMs: number;
  private readonly detached: Detached;
  private readonly reportError: DetachedRejectionSink;

  constructor(options: {
    gracePeriodMs: number;
    detached: Detached;
    /** Where a failure that changes nothing for the turn is reported. */
    reportError: DetachedRejectionSink;
  }) {
    this.gracePeriodMs = options.gracePeriodMs;
    this.detached = options.detached;
    this.reportError = options.reportError;
  }

  /** The process that keeps `session`, if this adapter made it. */
  static of(session: HarnessLiveSession): CodexProcess | undefined {
    return KEPT.get(session);
  }

  /** The handlers the process is started with. */
  readonly handlers: AppServerHandlers = {
    notification: (method, params) => {
      this.observe(method, params);
      this.target.notification(method, params);
    },
    request: (id, method, params) => {
      this.target.request(id, method, params);
    },
    violation: (message) => {
      this.target.violation(message);
    },
    exit: (exit) => {
      this.target.exit(exit);
    },
  };

  /** The started process; set once, right after it started. */
  attach(client: AppServerClient) {
    this.attached = client;
  }

  get client(): AppServerClient {
    return this.attached ?? panic("Codex process: used before it was attached");
  }

  /** Hand the process's messages to the turn that holds it now. */
  route(handlers: CodexMessageHandlers) {
    this.target = handlers;
  }

  /** The thread the process's turns run on, open at what `asked` says. */
  open(threadId: string, asked: CodexPermissionsAsked) {
    this.threadId = threadId;
    this.asked = asked;
    this.checkPermissions();
  }

  /** Whether the session still runs at what was asked, or stricter. */
  permissionsKept(): boolean {
    return this.asked !== null && !this.widened;
  }

  /**
   * Compare what the main thread and its subagents last reported with what
   * was asked. A change to the same or to stricter settings, as a turn's own
   * model or effort causes, is none.
   */
  private checkPermissions() {
    const { asked, threadId } = this;
    if (asked === null || threadId === null || this.widened) {
      return;
    }
    const kept = [threadId, ...this.subagents].every((thread) => {
      const reported = this.reported.get(thread);
      return reported === undefined || keepsPermissions(reported, asked);
    });
    if (!kept) {
      this.widen();
    }
  }

  private widen() {
    if (this.widened) {
      return;
    }
    this.widened = true;
    this.target.permissionsWidened();
  }

  private observeSettings(params: unknown) {
    const parsed = v.safeParse(
      CODEX_NOTIFICATIONS["thread/settings/updated"],
      params,
    );
    if (!parsed.success) {
      // Changed to something stella cannot read.
      this.widen();
      return;
    }
    const { threadId, threadSettings } = parsed.output;
    const { sandboxPolicy, ...settings } = threadSettings;
    this.reported.set(threadId, { ...settings, sandbox: sandboxPolicy });
    this.checkPermissions();
  }

  /** The turn's end: keep the process for its background work, or end it. */
  readonly turnBackground: HarnessTurnBackground<AppServerClient> = {
    keep: async (client) => this.keep(client),
    stopBackground: async (client) => this.stop(client),
  };

  /**
   * The next turn takes the process `session` keeps; `false` once that
   * session is ending or ended. A turn the main thread started itself is let
   * end first: Codex would add the next turn's prompt to it. One that does
   * not end within the grace period leaves the process to be ended instead.
   */
  async take(session: HarnessLiveSession): Promise<boolean> {
    const ownTurn = this.ownTurn;
    if (ownTurn !== null) {
      await settlesWithin(ownTurn.ended.promise, this.gracePeriodMs);
    }
    const kept = this.kept;
    if (this.ownTurn !== null || kept?.session !== session || !kept.take()) {
      return false;
    }
    this.kept = null;
    return true;
  }

  /** Ends every background terminal of the thread, and every subagent. */
  async stop(client: AppServerClient) {
    const { threadId } = this;
    if (threadId === null) {
      return;
    }
    await Promise.all([
      this.cleanTerminals(client, threadId),
      ...[...this.subagents]
        .filter((agent) => agent !== threadId)
        .map(async (agent) => {
          if (this.standings.get(agent) === "working") {
            await this.interruptTurn(client, agent);
          }
          await this.cleanTerminals(client, agent);
        }),
    ]);
  }

  /** A harness without it (an older release) still ends with its process. */
  private async cleanTerminals(client: AppServerClient, threadId: string) {
    (
      await client.request("thread/backgroundTerminals/clean", { threadId })
    ).unwrapOr(undefined);
  }

  /** One that is refused ran no turn any more, or ends with the process. */
  private async interruptTurn(client: AppServerClient, threadId: string) {
    (
      await client.request("turn/interrupt", {
        threadId,
        turnId: CODEX_CURRENT_TURN,
      })
    ).unwrapOr(undefined);
  }

  private async keep(
    client: AppServerClient,
  ): Promise<HarnessLiveSession | null> {
    const { threadId } = this;
    if (threadId === null) {
      return null;
    }
    // Between turns from here on, before the first wait: a subagent may ask
    // for something while the terminals are listed.
    this.ownTurn = null;
    this.route(this.betweenTurns(client, threadId));
    if (this.widened) {
      await client.kill();
      return null;
    }
    await this.refresh(client, threadId);
    if (this.background.done || !this.permissionsKept()) {
      return null;
    }
    const kept = keepLiveSession({
      harness: "codex",
      sessionId: harnessSessionId(threadId),
      process: client,
      background: this.background,
      gracePeriodMs: this.gracePeriodMs,
      stopBackground: async () => this.stop(client),
      // Codex says nothing of a session it could not save.
      sessionLost: () => null,
      detached: this.detached,
    });
    this.kept = kept;
    KEPT.set(kept.session, this);
    return kept.session;
  }

  /** The process's messages between stella's turns. */
  private betweenTurns(
    client: AppServerClient,
    threadId: string,
  ): CodexMessageHandlers {
    return {
      notification: (method, params) => {
        if (method === "turn/started" || method === "turn/completed") {
          this.watchOwnTurn({ client, threadId, method, params });
        }
      },
      // Codex takes the error as a refusal, and the subagent goes on.
      request: (id, method) => {
        client.respondError(
          id,
          METHOD_NOT_FOUND,
          `No turn is running to answer ${method}.`,
        );
      },
      // A process that breaks the protocol between turns is not kept.
      violation: () => {
        this.endKept("codex-live.violation");
      },
      exit: () => undefined,
      // Nor is one whose session opened up: a subagent could act unasked
      // until it exits. The next turn starts another.
      permissionsWidened: () => {
        this.detached(client.kill(), "codex-live.permissions");
        this.endKept("codex-live.permissions");
      },
    };
  }

  private endKept(context: Parameters<Detached>[1]) {
    const { kept } = this;
    if (kept !== null) {
      this.detached(kept.session.end(), context);
    }
  }

  /** A turn the main thread starts itself between turns is interrupted. */
  private watchOwnTurn({
    client,
    threadId,
    method,
    params,
  }: {
    client: AppServerClient;
    threadId: string;
    method: "turn/started" | "turn/completed";
    params: unknown;
  }) {
    const parsed = v.safeParse(CODEX_NOTIFICATIONS[method], params);
    if (!parsed.success || parsed.output.threadId !== threadId) {
      return;
    }
    const { id } = parsed.output.turn;
    if (method === "turn/completed") {
      if (this.ownTurn?.id === id) {
        this.ownTurn.ended.resolve(undefined);
        this.ownTurn = null;
      }
      return;
    }
    this.ownTurn = { id, ended: Promise.withResolvers<undefined>() };
    this.detached(this.interruptTurn(client, threadId), "codex-live.interrupt");
  }

  /**
   * Which background terminals run now, read from the harness. A harness
   * without the list (an older release) keeps none past a turn. One that
   * fails to list them is reported, and the commands its notifications show
   * started and not completed stand in: a failed read is not an empty one,
   * and ending those commands would end work the agent still runs.
   */
  private async refresh(client: AppServerClient, threadId: string) {
    const completed = new Set<string>();
    this.completedWhileListing = completed;
    const listed = await listTerminals(client, threadId);
    this.completedWhileListing = null;
    const inventory = Result.isOk(listed)
      ? listed.value
      : this.inventoryWithout(listed.error);
    // A command that exited while the list was on its way is not running.
    this.terminals = new Set(
      [...inventory].filter((itemId) => !completed.has(itemId)),
    );
    this.count();
  }

  /** Count what runs in the background now, and the reports still unread. */
  private count() {
    const agents = [...this.subagents].map((agent) =>
      this.standings.get(agent),
    );
    this.background.set(
      this.terminals.size +
        agents.filter((standing) => standing === "working").length,
      agents.filter(
        (standing) => standing === "ended" || standing === "offered",
      ).length,
    );
  }

  /** What runs in the background when the harness did not list it. */
  private inventoryWithout(error: CodexTerminalListError): ReadonlySet<string> {
    if (error.reason === "unsupported") {
      return new Set();
    }
    // A process stopped for its permissions answers nothing more.
    if (!this.widened) {
      this.reportError(error, "codex-live.list");
    }
    return new Set(this.runningCommands);
  }

  /**
   * Keep count of the background work from the process's notifications,
   * whichever turn holds it. One that does not have its shape says nothing
   * here; the turn that holds the process answers for it.
   */
  private observe(method: string, params: unknown) {
    switch (method) {
      case "turn/started":
      case "turn/completed": {
        const parsed = v.safeParse(CODEX_NOTIFICATIONS[method], params);
        if (!parsed.success) {
          return;
        }
        if (parsed.output.threadId === this.threadId) {
          this.withdrawReports();
        } else {
          this.standings.set(
            parsed.output.threadId,
            standingAfter(method, parsed.output.turn.status),
          );
          this.count();
        }
        return;
      }
      case "thread/settings/updated":
        this.observeSettings(params);
        return;
      case "thread/tokenUsage/updated": {
        const parsed = v.safeParse(CODEX_NOTIFICATIONS[method], params);
        if (
          parsed.success &&
          parsed.output.threadId === this.threadId &&
          this.responding
        ) {
          this.moveReports("ended", "offered");
        }
        return;
      }
      case "item/started":
      case "item/completed": {
        const envelope = v.safeParse(CODEX_NOTIFICATIONS[method], params);
        if (!envelope.success) {
          return;
        }
        const onMain = envelope.output.threadId === this.threadId;
        if (onMain && method === "item/started") {
          this.observeResponse(envelope.output.item.type);
        }
        const parsed = v.safeParse(ItemNotificationSchema, params);
        if (parsed.success) {
          this.observeItem({
            phase: method,
            onMain,
            item: parsed.output.item,
          });
        }
        return;
      }
      default:
    }
  }

  private observeItem({
    phase,
    onMain,
    item,
  }: {
    phase: "item/started" | "item/completed";
    onMain: boolean;
    item: CodexItem;
  }) {
    switch (item.type) {
      case "commandExecution":
        if (phase === "item/started") {
          if (onMain) {
            this.runningCommands.add(item.id);
          }
          return;
        }
        this.commandExited(item.id);
        return;
      case "collabAgentToolCall":
      case "subAgentActivity":
        this.observeSubagents(item);
        return;
      case "userMessage":
      case "agentMessage":
      case "reasoning":
      case "fileChange":
      case "mcpToolCall":
      case "webSearch":
      case "imageView":
        // None of these outlives the turn.
        return;
      default:
        item satisfies never;
        panic("Unhandled Codex item");
    }
  }

  /** What a started item of the main thread's turn says of its responses. */
  private observeResponse(itemType: string) {
    switch (itemType) {
      case "userMessage":
      case "hookPrompt":
      case "subAgentActivity":
        // Not the model's own.
        return;
      case "contextCompaction":
        // The request after it may leave the reports out, as a first one may.
        this.withdrawReports();
        return;
      case "agentMessage":
      case "reasoning":
        // Only these start a response; a tool's item may trail the last one.
        this.moveReports("offered", "read");
        this.responding = true;
        return;
      default:
        this.responding = true;
    }
  }

  /** A background terminal's item completes once its command exits. */
  private commandExited(itemId: string) {
    this.runningCommands.delete(itemId);
    this.completedWhileListing?.add(itemId);
    if (!this.terminals.has(itemId)) {
      return;
    }
    this.terminals = new Set(
      [...this.terminals].filter((terminal) => terminal !== itemId),
    );
    this.count();
  }

  /**
   * The agents a call started or addressed, on whichever thread it ran: a
   * subagent may start its own. One just spawned works from then on, unless
   * its turn already said how it stands: its thread's notifications may come
   * ahead of the spawn's own.
   */
  private observeSubagents(item: SubagentItem) {
    for (const agent of addressedAgents(item)) {
      this.subagents.add(agent);
    }
    for (const agent of spawnedAgents(item)) {
      if (!this.standings.has(agent)) {
        this.standings.set(agent, "working");
      }
    }
    this.count();
    this.checkPermissions();
  }

  private withdrawReports() {
    this.responding = false;
    this.moveReports("offered", "ended");
  }

  private moveReports(from: SubagentStanding, to: SubagentStanding) {
    for (const [agent, standing] of this.standings) {
      if (standing === from) {
        this.standings.set(agent, to);
      }
    }
    this.count();
  }
}
