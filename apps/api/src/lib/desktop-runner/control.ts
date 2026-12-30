import { panic, Result, TaggedError } from "better-result";
import * as v from "valibot";

import type { AgentHarness } from "@stll/api-contract/agent-harness";
import type {
  ChatAgentPermissionSubjectType,
  RunAgentPermissions,
} from "@stll/api-contract/chat-agent-permission-subject";
import type { ChatBackgroundTasks } from "@stll/api-contract/chat-background-tasks";
import type { ChatLocalRunDocument } from "@stll/api-contract/chat-local-run-document-call";
import type { DesktopRunnerRequestEvent } from "@stll/api-contract/chat-local-run-request";
import type { ChatLocalRunSteerOutcome } from "@stll/api-contract/chat-run-target";
import {
  CHAT_TURN_STEERING,
  type ChatTurnSteering,
} from "@stll/api-contract/chat-send-intent";
import {
  DESKTOP_RUNNER_ATTACHMENT_LINK_MAX_LENGTH,
  DESKTOP_RUNNER_DESKTOP_MESSAGE,
  DESKTOP_RUNNER_HARNESS_STATE,
  DESKTOP_RUNNER_LIMITS,
  DESKTOP_RUNNER_MAX_FRAME_BYTES,
  DESKTOP_RUNNER_MAX_TOKEN_LENGTH,
  DESKTOP_RUNNER_RUN_SANDBOX,
  DESKTOP_RUNNER_SERVER_MESSAGE,
  DESKTOP_RUNNER_TIMING,
  type DesktopRunnerApprovalMode,
  type DesktopRunnerHarnessReport,
  type DesktopRunnerLimits,
  type DesktopRunnerLinkedFolder,
  type DesktopRunnerReasoningEffort,
  type DesktopRunnerServerMessage,
  desktopRunnerServerMessageSchema,
  type DesktopRunnerTiming,
  understoodAgentPermissions,
} from "@stll/api-contract/desktop-runner";
import {
  listsLocalRunNetworkHosts,
  localRunNetworkHostsOf,
  type LocalRunNetworkPolicy,
} from "@stll/api-contract/local-run-network";

import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { pairAppCall, recordAppCall } from "@/api/lib/desktop-runner/app-calls";
import {
  answerDocumentCall,
  claimDocumentCall,
  closeLeftBehindDocumentCall,
  closeUnclaimedDocumentCall,
  declineDocumentCall,
  listOpenDocumentCalls,
  openDocumentCall,
  readDocumentCall,
  readPlacedSuggestions,
  readRunDocument,
} from "@/api/lib/desktop-runner/document-calls";
import type { DesktopRunnerDoorbell } from "@/api/lib/desktop-runner/doorbell";
import {
  type FolderRestoreView,
  type MessageFolderRestore,
  readMessageFolderRestore,
  type RequestedFolderRestore,
  requestFolderRestore,
} from "@/api/lib/desktop-runner/folder-restores";
import {
  openRunAnswer,
  type RunAnswerMessage,
  sealRunAnswer,
  storedRunAnswerSchema,
} from "@/api/lib/desktop-runner/sealed-answers";
import type {
  FolderDiffAnswer,
  FolderDiffRequest,
} from "@/api/lib/desktop-runner/session";
import {
  copyStepContents,
  isStepRunOpen,
  openStepImage,
  recordStepTooLarge,
  storeStepImage,
  storeStepText,
} from "@/api/lib/desktop-runner/step-contents";
import {
  type AnsweredRequest,
  approveLinkedFolder,
  type ChatRunBinding,
  type ChatRunForRequest,
  type ChatRunSession,
  type ChatTurnRunOptions,
  countOpenCompletionRuns,
  type DesktopRunnerDb,
  type DesktopRunnerRunView,
  type HandedOverChatRun,
  insertAssignedRun,
  type InsertedCommand,
  insertRunCommand,
  type MemberRunner,
  type QueuedSiteGrants,
  queueRunSiteGrants,
  readChatRunForRequest,
  readChatRunSession,
  readConnectedRunners,
  readHandedOverChatRun,
  readMemberRunners,
  readOpenRunChatThread,
  readRun,
  readRunInputText,
  readRunOutputFile,
  readRunRequestAnswer,
  readRunRequestClosure,
  readSteerableChatRun,
  readStoredRunEvents,
  readThreadBackgroundTasks,
  recordChatReadSeq,
  requestThreadBackgroundStop,
  type RunOwner,
  type StoredRunEvent,
} from "@/api/lib/desktop-runner/store";
import {
  admitRunCall,
  recordAskedCall,
} from "@/api/lib/desktop-runner/tool-grants";
import { DatabaseError } from "@/api/lib/errors/tagged-errors";
import type { ChatMessageMarkdown } from "@/api/lib/markdown/chat-message";
import { logger } from "@/api/lib/observability/logger";

type ReadyHarnessReport = Extract<
  DesktopRunnerHarnessReport,
  { state: typeof DESKTOP_RUNNER_HARNESS_STATE.ready }
>;

/** A command whose fields the wire contract refuses. */
class DesktopRunnerCommandInvalid extends TaggedError(
  "DesktopRunnerCommandInvalid",
)<{ message: string; kind: DesktopRunnerServerMessage["type"] }> {}

export type DesktopRunnerControlError =
  DesktopRunnerCommandInvalid | DatabaseError;

type AnyRunStart = Extract<
  DesktopRunnerServerMessage,
  { type: typeof DESKTOP_RUNNER_SERVER_MESSAGE.runStart }
>;
type RunStart = Exclude<AnyRunStart, { kind: "completion" }>;
type CompletionRunStart = Extract<AnyRunStart, { kind: "completion" }>;
type RunInput = Extract<
  DesktopRunnerServerMessage,
  { type: typeof DESKTOP_RUNNER_SERVER_MESSAGE.runInput }
>;
type RunApproval = Extract<
  DesktopRunnerServerMessage,
  { type: typeof DESKTOP_RUNNER_SERVER_MESSAGE.runApproval }
>;

/** Which of a member's computers can take a run of `harness`. */
export type PickedDesktop =
  | {
      type: "available";
      desktopId: string;
      harness: ReadyHarnessReport;
      /** The computer's linked folders, and those runs may work in. */
      linkedFolders: readonly DesktopRunnerLinkedFolder[];
      approvedFolderIds: readonly string[];
      /** The kinds of standing permission the computer understands. */
      agentPermissionTypes: readonly ChatAgentPermissionSubjectType[];
    }
  /** No computer of the member has an open runner socket. */
  | { type: "no_computer" }
  /** The most recently seen computer cannot run the harness now. */
  | {
      type: "harness_unavailable";
      desktopId: string;
      report: DesktopRunnerHarnessReport | null;
    };

/** A file a run copies: where it lands and which stored file it is. */
export type LocalRunAttachment = {
  path: string;
  fileId: string;
  fileName: string;
  s3Key: string;
};

/**
 * A file the member attached to a message. A run is also handed the document
 * open beside the chat, which is no file of its messages: the mark keeps that
 * one out of what only reads the conversation, such as a consult's models.
 */
export type MessageFileAttachment = LocalRunAttachment & { source: "message" };

export type StartLocalRunInput = {
  owner: RunOwner;
  desktopId: string;
  harness: AgentHarness;
  harnessVersion: string;
  model: string;
  /** The effort the run asks the model for; the computer must report it. */
  reasoningEffort: DesktopRunnerReasoningEffort | null;
  /** How much the run asks before it acts; the computer must report it. */
  approvals: DesktopRunnerApprovalMode;
  /**
   * The websites the member always allows browser steps on, as stored when
   * the run starts; the computer's browser gate reads them.
   */
  browserSiteGrants: readonly string[];
  /**
   * What the member lets the run's agent do without asking, of the kinds the
   * computer said it understands (`PickedDesktop.agentPermissionTypes`).
   */
  agentPermissions: RunAgentPermissions;
  /**
   * What the organization lets the run reach on the internet, as stored when
   * the turn starts. A limited run goes only to a computer that keeps it.
   */
  network: LocalRunNetworkPolicy;
  /** The harness session the run continues, and how (`readChatRunSession`). */
  session: ChatRunSession;
  instructions: string;
  messages: RunStart["messages"];
  /** Files to copy into the run's folder; each link is signed on every send. */
  attachments: readonly LocalRunAttachment[];
  /** Where the run reaches the workspace; its token is minted on every send. */
  mcp: Omit<RunStart["mcp"], "token" | "expiresAt">;
  /** Workspaces already authorized for this member and run. */
  workspaceIds: readonly SafeId<"workspace">[];
  /**
   * A folder linked on the computer for the run to work in, which the
   * computer must report available and the member must have let runs use;
   * `null` for the chat's own folder.
   */
  linkedFolderId: string | null;
  /** The chat turn that starts and reads the run, when one does. */
  chat?: ChatRunBinding | null;
  /** The document the run may suggest changes to, if any. */
  openDocument?: ChatLocalRunDocument | null;
};

export type StartLocalRunOutcome =
  /** The run's id is minted here, so no caller-chosen id can name another's run. */
  | { type: "assigned"; runId: string }
  | { type: "no_computer" }
  | {
      type: "harness_unavailable";
      report: DesktopRunnerHarnessReport | null;
    }
  | { type: "model_unavailable" }
  | { type: "reasoning_effort_unavailable" }
  | { type: "approvals_unavailable" }
  /** The run's network is limited and the computer cannot keep the limit. */
  | { type: "network_policy_unavailable" }
  /** The chat's folder is being restored on its computer. */
  | { type: "folder_busy" }
  /** The linked folder is not available, or runs may not work in it yet. */
  | { type: "folder_unavailable" }
  /** The message would not fit one frame, even with the longest token. */
  | { type: "too_large" };

/**
 * A completion run: one turn over `messages` on the member's computer, with
 * no tools, folder, files, MCP token or approvals. Its final message is the
 * answer, JSON matching `outputSchema` when one is given.
 */
type StartCompletionRunInput = {
  owner: RunOwner;
  desktopId: string;
  harness: AgentHarness;
  harnessVersion: string;
  model: string;
  reasoningEffort: DesktopRunnerReasoningEffort | null;
  instructions: string;
  messages: CompletionRunStart["messages"];
  /**
   * Images and PDFs the model reads with the messages, each within
   * `DESKTOP_RUNNER_MODEL_INPUT_LIMITS`; the computer's harness must report
   * `completion_attachments`. Each link is signed on every send.
   */
  attachments?: readonly LocalRunAttachment[];
  outputSchema?: CompletionRunStart["outputSchema"];
  /**
   * Matters whose content the completion draws on (for example a matter-scoped
   * chat's own workspace and referenced matters). Recording them lets
   * `runReachesItsMattersSql` revoke the completion run before attachment
   * links are signed or redelivered if matter access changes.
   */
  workspaceIds?: readonly SafeId<"workspace">[];
  /** Optional override for interactive consult runs so they do not starve background actions. */
  maxOpenCompletions?: number;
};

type StartCompletionRunOutcome =
  | Exclude<
      StartLocalRunOutcome,
      {
        type:
          | "approvals_unavailable"
          | "network_policy_unavailable"
          | "folder_busy"
          | "folder_unavailable";
      }
    >
  | { type: "completion_busy" };

export type QueueCommandOutcome =
  | { type: "queued" }
  | Exclude<InsertedCommand, { type: "queued" }>
  /** The message would not fit one frame. */
  | { type: "too_large" };

export type DesktopRunnerEventPage = {
  readonly items: readonly StoredRunEvent[];
  /** Pass as `afterSeq` for the next page; `null` when this page was the last. */
  readonly nextAfterSeq: number | null;
};

/**
 * The longest token a send may mint, standing in for it: a message checked
 * with it fits a frame with any token.
 */
const TOKEN_SHAPE = "t".repeat(DESKTOP_RUNNER_MAX_TOKEN_LENGTH);
const ATTACHMENT_LINK_SHAPE = "https://".padEnd(
  DESKTOP_RUNNER_ATTACHMENT_LINK_MAX_LENGTH,
  "l",
);

/** Whether `message`, as sent, fits one frame. */
const fitsOneFrame = (message: unknown) =>
  Buffer.byteLength(JSON.stringify(message)) <= DESKTOP_RUNNER_MAX_FRAME_BYTES;
const MAX_EVENT_PAGE = 500;
const MAX_CANDIDATE_RUNNERS = 10;
/**
 * How long an undo waits for its computer's socket to take it. A computer that
 * is away is refused at once; this only covers a socket that drops in between,
 * so the files never change long after the member asked.
 */
const FOLDER_RESTORE_WAIT_MS = 2 * 60_000;

/** How long `readFolderRestore({ includeDiff: true })` waits for the computer. */
const FOLDER_DIFF_TIMEOUT_MS = 5000;

type RequestFolderDiff = (
  sessionId: string,
  request: FolderDiffRequest,
) => Promise<FolderDiffAnswer | null>;

type ControlOptions = {
  db: DesktopRunnerDb;
  doorbell: DesktopRunnerDoorbell;
  now?: () => Date;
  timing?: Partial<DesktopRunnerTiming>;
  limits?: Partial<DesktopRunnerLimits>;
  requestFolderDiff?: RequestFolderDiff | undefined;
  /** Tells an account that a stop of a chat's background work was asked for. */
  announceBackgroundTasks?: ((owner: RunOwner) => void) | undefined;
};

/** What every control operation reads from. */
type ControlDeps = {
  readonly db: DesktopRunnerDb;
  readonly doorbell: DesktopRunnerDoorbell;
  readonly now: () => Date;
  readonly timing: DesktopRunnerTiming;
  readonly limits: DesktopRunnerLimits;
  readonly requestFolderDiff?: RequestFolderDiff | undefined;
  readonly announceBackgroundTasks?: ((owner: RunOwner) => void) | undefined;
};

const toDatabaseError = (cause: unknown) =>
  new DatabaseError({ message: "Desktop runner store is unavailable", cause });

/** What a run's steps produced, as the gateway's owner connection handles it. */
const stepContentControl = (db: DesktopRunnerDb) => ({
  /** Store a step's text for the owner's run that is still going. */
  storeStepText: async (options: Parameters<typeof storeStepText>[1]) =>
    await Result.tryPromise({
      try: async () => await storeStepText(db, options),
      catch: toDatabaseError,
    }),
  /** Record a step whose content was too large to send. */
  recordStepTooLarge: async (
    options: Parameters<typeof recordStepTooLarge>[1],
  ) =>
    await Result.tryPromise({
      try: async () => await recordStepTooLarge(db, options),
      catch: toDatabaseError,
    }),
  /** Whether a step of the owner's run takes an image. */
  openStepImage: async (options: Parameters<typeof openStepImage>[1]) =>
    await Result.tryPromise({
      try: async () => await openStepImage(db, options),
      catch: toDatabaseError,
    }),
  /** Name a stored chat file as a step's image. */
  storeStepImage: async (options: Parameters<typeof storeStepImage>[1]) =>
    await Result.tryPromise({
      try: async () => await storeStepImage(db, options),
      catch: toDatabaseError,
    }),
  /** Copy the stored steps of a forked thread's messages to the fork. */
  copyStepContents: async (options: Parameters<typeof copyStepContents>[1]) =>
    await Result.tryPromise({
      try: async () => await copyStepContents(db, options),
      catch: toDatabaseError,
    }),
  /** Whether the owner's run is still going in this thread. */
  isStepRunOpen: async (options: Parameters<typeof isStepRunOpen>[1]) =>
    await Result.tryPromise({
      try: async () => await isStepRunOpen(db, options),
      catch: toDatabaseError,
    }),
});

const invalid = (
  kind: DesktopRunnerServerMessage["type"],
  issues: v.BaseIssue<unknown>[],
) =>
  new DesktopRunnerCommandInvalid({
    kind,
    message: `${kind} is invalid: ${issues.map(({ message }) => message).join("; ")}`,
  });

/** The parts of a run whose length the caller's content decides. */
const RUN_CONTENT_FIELDS: ReadonlySet<unknown> = new Set([
  "instructions",
  "messages",
]);

/** The run is well formed and only holds more than one may. */
const refusedForLength = (issues: readonly v.BaseIssue<unknown>[]): boolean =>
  issues.every(
    ({ path, type }) =>
      type === "max_length" && RUN_CONTENT_FIELDS.has(path?.at(0)?.key),
  );

/** Runners seen this recently may take a run. */
const seenSince = ({ now, timing }: ControlDeps) =>
  new Date(now().getTime() - timing.runnerFreshnessMs);

type PickDesktopOptions = {
  owner: RunOwner;
  harness: AgentHarness;
  /** Only this computer, as a turn in a folder linked on it needs. */
  desktopId?: string;
};

const pickDesktop = async (
  deps: ControlDeps,
  { owner, harness, desktopId }: PickDesktopOptions,
): Promise<Result<PickedDesktop, DatabaseError>> => {
  const read = await Result.tryPromise({
    try: async () =>
      await readConnectedRunners(deps.db, {
        ...owner,
        seenSince: seenSince(deps),
        limit: MAX_CANDIDATE_RUNNERS,
      }),
    catch: toDatabaseError,
  });
  if (read.isErr()) {
    return read;
  }
  const runners =
    desktopId === undefined
      ? read.value
      : read.value.filter((runner) => runner.desktopId === desktopId);
  for (const runner of runners) {
    const report = runner.harnesses.find(({ id }) => id === harness);
    // Only what the computer reports `ready` is routed to.
    if (report?.state === DESKTOP_RUNNER_HARNESS_STATE.ready) {
      return Result.ok({
        type: "available",
        desktopId: runner.desktopId,
        harness: report,
        linkedFolders: runner.linkedFolders,
        approvedFolderIds: runner.approvedFolderIds,
        agentPermissionTypes: understoodAgentPermissions(runner.capabilities),
      });
    }
  }
  const reported = runners.find((runner) =>
    runner.harnesses.some(({ id }) => id === harness),
  );
  const chosen = reported ?? runners.at(0);
  return Result.ok(
    chosen === undefined
      ? { type: "no_computer" }
      : {
          type: "harness_unavailable",
          desktopId: chosen.desktopId,
          report: chosen.harnesses.find(({ id }) => id === harness) ?? null,
        },
  );
};

/**
 * What a run is told when its chat's folder was put back since the last run:
 * written by the server, so the harness knows its earlier edits are gone.
 */
export const FOLDER_RESTORED_NOTE =
  "Note from stella: the member undid the file changes of an earlier reply, so the working folder is as it was before that reply. Read files again before relying on what you saw or wrote earlier.";

/** The messages with the note added to the newest member message. */
const withRestoredNote = (
  messages: RunStart["messages"],
): RunStart["messages"] => {
  const note = { type: "text", content: FOLDER_RESTORED_NOTE };
  const last = messages.at(-1);
  if (last?.role !== "user") {
    return [...messages, { role: "user", content: [note] }];
  }
  const content: unknown = last["content"];
  let parts: readonly unknown[] = [];
  if (typeof content === "string") {
    parts = [{ type: "text", content }];
  } else if (Array.isArray(content)) {
    parts = content;
  }
  return [...messages.slice(0, -1), { ...last, content: [...parts, note] }];
};

/** A session as `run.start` carries it. */
const runStartSession = (session: ChatRunSession) => {
  switch (session.type) {
    case "fresh":
      return {
        harnessSessionId: null,
        harnessForkBoundary: null,
        harnessSessionLost: null,
      };
    case "lost":
      return {
        harnessSessionId: null,
        harnessForkBoundary: null,
        harnessSessionLost: session.reason,
      };
    case "resume":
      return {
        harnessSessionId: session.sessionId,
        harnessForkBoundary: null,
        harnessSessionLost: null,
      };
    case "fork":
      return {
        harnessSessionId: session.sessionId,
        harnessForkBoundary: session.boundary,
        harnessSessionLost: null,
      };
    default:
      session satisfies never;
      return panic("Unknown chat run session");
  }
};

const PREFLIGHT_RUN_ID = "00000000-0000-7000-8000-000000000000";

const buildRunStartPayloads = (input: StartLocalRunInput, runId: string) => {
  const chat = input.chat ?? null;
  const plain = {
    type: DESKTOP_RUNNER_SERVER_MESSAGE.runStart,
    runId,
    // A chat's turns share a folder; a run outside a chat keeps its own.
    folderId: input.chat?.threadId ?? runId,
    linkedFolderId: input.linkedFolderId,
    harness: input.harness,
    harnessVersion: input.harnessVersion,
    model: input.model,
    reasoningEffort: input.reasoningEffort,
    ...runStartSession(input.session),
    instructions: input.instructions,
    messages: input.messages,
    attachments: input.attachments.map(({ path, s3Key }) => ({ path, s3Key })),
    policy: {
      network: input.network.mode,
      ...(listsLocalRunNetworkHosts(input.network.mode)
        ? { allowedDomains: localRunNetworkHostsOf(input.network) }
        : {}),
      fs: DESKTOP_RUNNER_RUN_SANDBOX.chat.fs,
      approvals: input.approvals,
      browserSiteGrants: input.browserSiteGrants,
      // A computer that understands no kind is sent a run as before.
      ...(input.agentPermissions.granted.length > 0 ||
      input.agentPermissions.offered.length > 0
        ? { agentPermissions: input.agentPermissions }
        : {}),
    },
    mcp: input.mcp,
  } as const;
  // A chat's run tells about a restore of its folder when one is not told yet;
  // the admission picks which is stored. The noted one is the larger, so its
  // check covers both.
  const withNote =
    chat === null
      ? plain
      : { ...plain, messages: withRestoredNote(input.messages) };
  return { chat, plain, withNote };
};

const checkRunStartWireFrame = (
  input: StartLocalRunInput,
  runId: string,
  now: Date,
) => {
  const { chat, plain, withNote } = buildRunStartPayloads(input, runId);
  const checked = v.safeParse(desktopRunnerServerMessageSchema, {
    ...withNote,
    attachments: input.attachments.map(({ path }) => ({
      path,
      url: ATTACHMENT_LINK_SHAPE,
    })),
    mcp: {
      ...plain.mcp,
      token: TOKEN_SHAPE,
      expiresAt: now.toISOString(),
    },
  });
  if (!checked.success) {
    if (refusedForLength(checked.issues)) {
      return { status: "too_large" as const };
    }
    return {
      status: "invalid" as const,
      kind: plain.type,
      issues: checked.issues,
    };
  }
  if (!fitsOneFrame(checked.output)) {
    return { status: "too_large" as const };
  }
  return { status: "ok" as const, chat, plain, withNote };
};

/**
 * Pure wire-frame preflight sharing `startRun`'s exact schema validation,
 * worst-case attachment/token/folder-restoration envelope, and frame byte cap.
 */
export const fitsRunStartWireFrame = (
  input: StartLocalRunInput,
  now: Date = new Date(0),
): boolean =>
  checkRunStartWireFrame(input, PREFLIGHT_RUN_ID, now).status === "ok";

const startRun = async (
  deps: ControlDeps,
  input: StartLocalRunInput,
): Promise<Result<StartLocalRunOutcome, DesktopRunnerControlError>> => {
  const runId = Bun.randomUUIDv7();
  const checked = checkRunStartWireFrame(input, runId, deps.now());
  if (checked.status === "invalid") {
    return Result.err(invalid(checked.kind, checked.issues));
  }
  if (checked.status === "too_large") {
    return Result.ok({ type: "too_large" });
  }
  const { chat, plain: message, withNote } = checked;
  const inserted = await Result.tryPromise({
    try: async () =>
      await insertAssignedRun(deps.db, {
        owner: input.owner,
        runId,
        desktopId: input.desktopId,
        harness: input.harness,
        harnessVersion: input.harnessVersion,
        model: input.model,
        reasoningEffort: input.reasoningEffort,
        run: {
          kind: "chat",
          approvals: input.approvals,
          network: input.network.mode,
        },
        workspaceIds: input.workspaceIds,
        linkedFolderId: input.linkedFolderId,
        chat,
        openDocument: input.openDocument ?? null,
        payload: { plain: message, withNote },
        now: deps.now(),
        leaseMs: deps.timing.leaseMs,
        seenSince: seenSince(deps),
      }),
    catch: toDatabaseError,
  });
  if (inserted.isErr()) {
    return inserted;
  }
  const outcome = inserted.value;
  if (outcome.type === "assigned") {
    deps.doorbell.ring(outcome.holder);
    return Result.ok({ type: "assigned", runId });
  }
  if (outcome.type === "completion_busy") {
    return panic("A chat run does not take a completion slot");
  }
  return Result.ok(outcome);
};

const startCompletionRun = async (
  deps: ControlDeps,
  input: StartCompletionRunInput,
): Promise<Result<StartCompletionRunOutcome, DesktopRunnerControlError>> => {
  const runId = Bun.randomUUIDv7();
  // A completion without files sends no attachment list at all.
  const attachments =
    input.attachments === undefined || input.attachments.length === 0
      ? null
      : input.attachments;
  const message = {
    type: DESKTOP_RUNNER_SERVER_MESSAGE.runStart,
    kind: "completion",
    runId,
    harness: input.harness,
    harnessVersion: input.harnessVersion,
    model: input.model,
    reasoningEffort: input.reasoningEffort,
    instructions: input.instructions,
    messages: input.messages,
    // Stored with each file's key; its link is signed when it is sent.
    ...(attachments === null
      ? {}
      : {
          attachments: attachments.map(({ path, s3Key }) => ({ path, s3Key })),
        }),
    ...(input.outputSchema === undefined
      ? {}
      : { outputSchema: input.outputSchema }),
    policy: DESKTOP_RUNNER_RUN_SANDBOX.completion,
  } as const;
  const checked = v.safeParse(desktopRunnerServerMessageSchema, {
    ...message,
    ...(attachments === null
      ? {}
      : {
          attachments: attachments.map(({ path }) => ({
            path,
            url: ATTACHMENT_LINK_SHAPE,
          })),
        }),
  });
  if (!checked.success) {
    return refusedForLength(checked.issues)
      ? Result.ok({ type: "too_large" })
      : Result.err(invalid(message.type, checked.issues));
  }
  if (!fitsOneFrame(checked.output)) {
    return Result.ok({ type: "too_large" });
  }
  const inserted = await Result.tryPromise({
    try: async () =>
      await insertAssignedRun(deps.db, {
        owner: input.owner,
        runId,
        desktopId: input.desktopId,
        harness: input.harness,
        harnessVersion: input.harnessVersion,
        model: input.model,
        reasoningEffort: input.reasoningEffort,
        run: {
          kind: "completion",
          attachments: attachments !== null,
          ...(input.maxOpenCompletions === undefined
            ? {}
            : { maxOpenCompletions: input.maxOpenCompletions }),
        },
        // No MCP token reaches a completion run, but chat-originated
        // completions may still carry matter-derived content and attachments.
        workspaceIds:
          input.workspaceIds === undefined
            ? []
            : [...new Set(input.workspaceIds)],
        linkedFolderId: null,
        chat: null,
        payload: { plain: message, withNote: message },
        now: deps.now(),
        leaseMs: deps.timing.leaseMs,
        seenSince: seenSince(deps),
      }),
    catch: toDatabaseError,
  });
  if (inserted.isErr()) {
    return inserted;
  }
  const outcome = inserted.value;
  switch (outcome.type) {
    case "assigned":
      deps.doorbell.ring(outcome.holder);
      return Result.ok({ type: "assigned", runId });
    case "completion_busy":
    case "no_computer":
    case "harness_unavailable":
    case "model_unavailable":
    case "reasoning_effort_unavailable":
      return Result.ok(outcome);
    case "approvals_unavailable":
    case "network_policy_unavailable":
    case "folder_busy":
    case "folder_unavailable":
      return panic(
        "A completion run asks for no approval mode, network or folder",
      );
    default:
      outcome satisfies never;
      return panic("Unknown run assignment");
  }
};

/** A queued command other than `run.start`, which `startRun` queues. */
type QueuedMessage = Extract<
  DesktopRunnerServerMessage,
  {
    type:
      | typeof DESKTOP_RUNNER_SERVER_MESSAGE.runInput
      | typeof DESKTOP_RUNNER_SERVER_MESSAGE.runApproval
      | typeof DESKTOP_RUNNER_SERVER_MESSAGE.runAnswer
      | typeof DESKTOP_RUNNER_SERVER_MESSAGE.runInterrupt
      | typeof DESKTOP_RUNNER_SERVER_MESSAGE.runCancel;
  }
>;

/** The id a command is idempotent on, and the request it answers. */
const commandKeyOf = (
  message: QueuedMessage,
): { commandKey: string; answers: AnsweredRequest | null } => {
  switch (message.type) {
    case DESKTOP_RUNNER_SERVER_MESSAGE.runInput:
      return { commandKey: message.inputId, answers: null };
    case DESKTOP_RUNNER_SERVER_MESSAGE.runApproval:
      return {
        commandKey: message.requestId,
        answers: {
          requestId: message.requestId,
          approvesCall: message.decision === "approve",
          askedBy: DESKTOP_RUNNER_DESKTOP_MESSAGE.runApprovalRequest,
        },
      };
    case DESKTOP_RUNNER_SERVER_MESSAGE.runAnswer:
      return {
        commandKey: message.requestId,
        answers: {
          requestId: message.requestId,
          approvesCall: false,
          askedBy: DESKTOP_RUNNER_DESKTOP_MESSAGE.runEvent,
        },
      };
    case DESKTOP_RUNNER_SERVER_MESSAGE.runInterrupt:
    case DESKTOP_RUNNER_SERVER_MESSAGE.runCancel:
      return { commandKey: message.runId, answers: null };
    default: {
      message satisfies never;
      return panic("Unknown desktop runner command");
    }
  }
};

/**
 * The command as the queue keeps it: as sent, except that answers to a
 * question are sealed (`sealed-answers.ts`).
 */
const storedPayloadOf = async (
  owner: RunOwner,
  message: QueuedMessage,
): Promise<object> => {
  switch (message.type) {
    case DESKTOP_RUNNER_SERVER_MESSAGE.runAnswer:
      return await sealRunAnswer(owner.organizationId, message);
    case DESKTOP_RUNNER_SERVER_MESSAGE.runInput:
    case DESKTOP_RUNNER_SERVER_MESSAGE.runApproval:
    case DESKTOP_RUNNER_SERVER_MESSAGE.runInterrupt:
    case DESKTOP_RUNNER_SERVER_MESSAGE.runCancel:
      return message;
    default: {
      message satisfies never;
      return panic("Unknown desktop runner command");
    }
  }
};

const queue = async (
  deps: ControlDeps,
  owner: RunOwner,
  message: QueuedMessage,
): Promise<Result<QueueCommandOutcome, DesktopRunnerControlError>> => {
  const checked = v.safeParse(desktopRunnerServerMessageSchema, message);
  if (!checked.success) {
    return Result.err(invalid(message.type, checked.issues));
  }
  if (!fitsOneFrame(checked.output)) {
    return Result.ok({ type: "too_large" });
  }
  const payload = await Result.tryPromise({
    try: async () => await storedPayloadOf(owner, message),
    catch: (cause) =>
      new DatabaseError({
        message: "Desktop runner command could not be sealed",
        cause,
      }),
  });
  if (payload.isErr()) {
    return payload;
  }
  const inserted = await Result.tryPromise({
    try: async () =>
      await insertRunCommand(deps.db, {
        owner,
        runId: message.runId,
        kind: message.type,
        payload: payload.value,
        limits: deps.limits,
        ...commandKeyOf(message),
      }),
    catch: toDatabaseError,
  });
  if (inserted.isErr()) {
    return inserted;
  }
  const outcome = inserted.value;
  if (outcome.type !== "queued") {
    return Result.ok(outcome);
  }
  // A desktop that is away receives the command when it reconnects.
  if (outcome.holder !== null) {
    deps.doorbell.ring(outcome.holder);
  }
  return Result.ok({ type: "queued" });
};

/**
 * The `run.site_grants` a run is sent, checked as `queue` checks a command:
 * a stored approval is an exact HTTPS origin, and the most a member keeps
 * fits one frame, so a set that fails either was corrupted.
 */
const siteGrantsMessage = ({
  runId,
  revision,
  origins,
}: {
  runId: string;
  revision: string;
  origins: readonly string[];
}): object => {
  const checked = v.safeParse(desktopRunnerServerMessageSchema, {
    type: DESKTOP_RUNNER_SERVER_MESSAGE.runSiteGrants,
    runId,
    revision,
    origins,
  });
  if (!checked.success) {
    return panic(
      invalid(DESKTOP_RUNNER_SERVER_MESSAGE.runSiteGrants, checked.issues)
        .message,
    );
  }
  return fitsOneFrame(checked.output)
    ? checked.output
    : panic("The member's website approvals outgrew one frame");
};

/**
 * Send the member's website approvals, as they stand now, to every run of
 * theirs still open on their computers, after a change to them: each run's
 * browser steps follow the newest set while the run goes on. A computer that
 * is away receives it when it reconnects. A run that holds as many commands
 * as one run may is left out, and logged.
 */
const pushSiteGrants = async (
  deps: ControlDeps,
  { owner }: { owner: RunOwner },
): Promise<Result<QueuedSiteGrants, DatabaseError>> => {
  const pushed = await Result.tryPromise({
    try: async () =>
      await queueRunSiteGrants(deps.db, {
        owner,
        revision: Bun.randomUUIDv7(),
        limits: deps.limits,
        compose: siteGrantsMessage,
      }),
    catch: toDatabaseError,
  });
  if (pushed.isErr()) {
    return pushed;
  }
  const { full, holders } = pushed.value;
  if (full.length > 0) {
    logger.warn("desktop_runner.site_grants_run_full", {
      runs: full.length,
    });
  }
  for (const holder of holders) {
    deps.doorbell.ring(holder);
  }
  return pushed;
};

type MessageRestoreOptions = {
  owner: RunOwner;
  threadId: SafeId<"chatThread">;
  messageId: SafeId<"chatMessage">;
};

export type RequestFolderRestoreOutcome =
  | { type: "accepted"; restore: FolderRestoreView }
  | Extract<RequestedFolderRestore, { type: "refused" }>;

/**
 * Ask the computer to put the chat's folder back as it was before the
 * message's turn; the restore id is minted here. A repeat answers the
 * restore of the same checkpoint that is still going or done.
 */
const requestRestore = async (
  deps: ControlDeps,
  options: MessageRestoreOptions,
): Promise<Result<RequestFolderRestoreOutcome, DatabaseError>> => {
  const requested = await Result.tryPromise({
    try: async () =>
      await requestFolderRestore(deps.db, {
        ...options,
        restoreId: Bun.randomUUIDv7(),
        now: deps.now(),
        seenSince: seenSince(deps),
        expiresInMs: FOLDER_RESTORE_WAIT_MS,
      }),
    catch: toDatabaseError,
  });
  if (requested.isErr()) {
    return requested;
  }
  const outcome = requested.value;
  switch (outcome.type) {
    case "queued":
      deps.doorbell.ring(outcome.holder);
      return Result.ok({ type: "accepted", restore: outcome.restore });
    case "existing":
      return Result.ok({ type: "accepted", restore: outcome.restore });
    case "refused":
      return Result.ok(outcome);
    default: {
      outcome satisfies never;
      return panic("Unknown folder restore outcome");
    }
  }
};

type RunOptions = { owner: RunOwner; runId: string };
type ReadEventsOptions = RunOptions & { afterSeq: number; limit: number };

const readEvents = async (
  deps: ControlDeps,
  { owner, runId, afterSeq, limit }: ReadEventsOptions,
): Promise<Result<DesktopRunnerEventPage, DatabaseError>> => {
  const bounded = Math.min(Math.max(1, Math.floor(limit)), MAX_EVENT_PAGE);
  const items = await Result.tryPromise({
    try: async () =>
      await readStoredRunEvents(deps.db, {
        owner,
        runId,
        afterSeq,
        limit: bounded,
      }),
    catch: toDatabaseError,
  });
  if (items.isErr()) {
    return items;
  }
  return Result.ok({
    items: items.value,
    nextAfterSeq:
      items.value.length < bounded ? null : (items.value.at(-1)?.seq ?? null),
  });
};

type SteerChatTurnOptions = {
  owner: RunOwner;
  chat: ChatRunBinding;
  inputId: string;
  /** The member's words as a sent message keeps them, never composer HTML. */
  text: ChatMessageMarkdown;
};

const steerChatTurn = async (
  deps: ControlDeps,
  { owner, chat, inputId, text }: SteerChatTurnOptions,
): Promise<Result<ChatLocalRunSteerOutcome, DesktopRunnerControlError>> => {
  const run = await Result.tryPromise({
    try: async () => await readSteerableChatRun(deps.db, { owner, chat }),
    catch: toDatabaseError,
  });
  if (run.isErr()) {
    return run;
  }
  if (run.value === null) {
    return Result.ok({ type: "refused", reason: "no_run" });
  }
  if (!run.value.steerable) {
    return Result.ok({ type: "refused", reason: "harness_cannot_steer" });
  }
  const queued = await queue(deps, owner, {
    type: DESKTOP_RUNNER_SERVER_MESSAGE.runInput,
    runId: run.value.runId,
    inputId,
    message: { role: "user", content: text },
  });
  return queued.map(steerOutcomeOf);
};

/**
 * Whether chat turn `chat` takes a message mid-turn: its open run's harness,
 * on the computer running it, last reported `steer`. A turn with no open run
 * for this member takes none.
 */
const readChatTurnSteering = async (
  deps: ControlDeps,
  options: ChatTurnRunOptions,
): Promise<Result<ChatTurnSteering, DesktopRunnerControlError>> => {
  const run = await Result.tryPromise({
    try: async () => await readSteerableChatRun(deps.db, options),
    catch: toDatabaseError,
  });
  return run.map((found) =>
    found?.steerable === true
      ? CHAT_TURN_STEERING.steerable
      : CHAT_TURN_STEERING.notSteerable,
  );
};

/** What a steer's `run.input` command became, as the chat is told. */
const steerOutcomeOf = (
  outcome: QueueCommandOutcome,
): ChatLocalRunSteerOutcome => {
  switch (outcome.type) {
    case "queued":
    case "duplicate":
      return { type: "queued" };
    case "run_not_found":
    case "run_ended":
      return { type: "refused", reason: "no_run" };
    case "command_limit":
      return { type: "refused", reason: "run_full" };
    case "not_requested":
      return panic("A run.input answers no request of the run");
    case "too_large":
      return panic("A steer the request bounds admit outgrew one frame");
    default:
      outcome satisfies never;
      return panic("Unhandled run command outcome");
  }
};

type BackgroundTasksOptions = {
  owner: RunOwner;
  threadId: SafeId<"chatThread">;
};

const threadBackground = (
  deps: ControlDeps,
  { owner, threadId }: BackgroundTasksOptions,
) => ({ owner, threadId, freshSince: seenSince(deps), now: deps.now() });

const readBackgroundTasks = async (
  deps: ControlDeps,
  options: BackgroundTasksOptions,
): Promise<Result<ChatBackgroundTasks, DatabaseError>> =>
  await Result.tryPromise({
    try: async () =>
      await readThreadBackgroundTasks(deps.db, threadBackground(deps, options)),
    catch: toDatabaseError,
  });

const stopBackgroundTasks = async (
  deps: ControlDeps,
  options: BackgroundTasksOptions,
): Promise<Result<ChatBackgroundTasks, DatabaseError>> => {
  const asked = await Result.tryPromise({
    try: async () =>
      await requestThreadBackgroundStop(
        deps.db,
        threadBackground(deps, options),
      ),
    catch: toDatabaseError,
  });
  if (asked.isErr()) {
    return asked;
  }
  for (const holder of asked.value) {
    deps.doorbell.ring(holder);
  }
  if (asked.value.length > 0) {
    deps.announceBackgroundTasks?.(options.owner);
  }
  return await readBackgroundTasks(deps, options);
};

type RunInputTextOptions = Parameters<typeof readRunInputText>[1];

const readSteeredText = async (
  deps: ControlDeps,
  options: RunInputTextOptions,
): Promise<Result<string | null, DatabaseError>> =>
  await Result.tryPromise({
    try: async () => await readRunInputText(deps.db, options),
    catch: toDatabaseError,
  });

/** The answer a run's request was given, as its command was queued. */
export type QueuedRequestAnswer =
  | { type: "approval"; decision: RunApproval["decision"] }
  | { type: "question"; answers: RunAnswerMessage["answers"] }
  /** Queued, but what it says can no longer be read. */
  | { type: "unreadable" };

const queuedAnswerOf = async (
  organizationId: RunOwner["organizationId"],
  payload: unknown,
): Promise<QueuedRequestAnswer> => {
  const sealed = v.safeParse(storedRunAnswerSchema, payload);
  if (sealed.success) {
    const opened = await openRunAnswer(organizationId, sealed.output);
    return opened.type === "opened"
      ? { type: "question", answers: opened.message.answers }
      : opened;
  }
  const message = v.safeParse(desktopRunnerServerMessageSchema, payload);
  return message.success &&
    message.output.type === DESKTOP_RUNNER_SERVER_MESSAGE.runApproval
    ? { type: "approval", decision: message.output.decision }
    : { type: "unreadable" };
};

/** What an answer reads of a run's requests (`request-answers.ts`). */
const requestReads = (db: DesktopRunnerDb) => ({
  /** The thread's run that asked request `requestId`. */
  readChatRunForRequest: async (
    options: Parameters<typeof readChatRunForRequest>[1],
  ): Promise<Result<ChatRunForRequest | null, DatabaseError>> =>
    await Result.tryPromise({
      try: async () => await readChatRunForRequest(db, options),
      catch: toDatabaseError,
    }),
  /** The queued answer to request `requestId` of the run, if there is one. */
  readRunRequestAnswer: async (
    options: Parameters<typeof readRunRequestAnswer>[1],
  ): Promise<Result<QueuedRequestAnswer | null, DatabaseError>> =>
    await Result.tryPromise({
      try: async () => {
        const stored = await readRunRequestAnswer(db, options);
        return stored === null
          ? null
          : await queuedAnswerOf(options.owner.organizationId, stored.payload);
      },
      catch: toDatabaseError,
    }),
  /** How the run reported request `requestId` closed, if it did. */
  readRunRequestClosure: async (
    options: Parameters<typeof readRunRequestClosure>[1],
  ): Promise<Result<DesktopRunnerRequestEvent | null, DatabaseError>> =>
    await Result.tryPromise({
      try: async () => await readRunRequestClosure(db, options),
      catch: toDatabaseError,
    }),
});

/**
 * What the rest of the API uses to run work on a member's computer: pick a
 * computer, queue commands for a run, read what the run produced. Commands are
 * stored before the doorbell rings, so a lost ring only delays them.
 */
type ReadFolderRestoreOptions = MessageRestoreOptions & {
  includeDiff?: boolean | undefined;
  signal?: AbortSignal | undefined;
};

const readFolderRestoreWithDiff = async (
  deps: ControlDeps,
  { includeDiff = false, signal, ...options }: ReadFolderRestoreOptions,
): Promise<Result<MessageFolderRestore | null, DatabaseError>> => {
  const read = await Result.tryPromise({
    try: async () =>
      await readMessageFolderRestore(deps.db, {
        ...options,
        now: deps.now(),
        seenSince: seenSince(deps),
      }),
    catch: toDatabaseError,
  });
  if (read.isErr()) {
    return read;
  }
  if (read.value === null) {
    return Result.ok(null);
  }
  const { diffTarget, ...base } = read.value;
  if (!includeDiff || base.files.type !== "available" || diffTarget === null) {
    return Result.ok(base);
  }
  const answer =
    deps.requestFolderDiff === undefined
      ? null
      : await deps.requestFolderDiff(diffTarget.sessionId, {
          requestId: Bun.randomUUIDv7(),
          folderId: diffTarget.folderId,
          linkedFolderId: diffTarget.linkedFolderId,
          runId: diffTarget.runId,
          timeoutMs: FOLDER_DIFF_TIMEOUT_MS,
          signal,
        });
  if (answer === null) {
    return Result.ok({
      ...base,
      files: { type: "available", changedFileCount: null },
    });
  }
  switch (answer.outcome) {
    case "ok":
      return Result.ok({
        ...base,
        files: {
          type: "available",
          changedFileCount: answer.changedFileCount,
        },
      });
    case "no_checkpoint":
      return Result.ok({
        ...base,
        files: { type: "unavailable", reason: "no_checkpoint" },
      });
    case "folder_busy":
    case "failed":
    case "unsupported":
      return Result.ok({
        ...base,
        files: { type: "available", changedFileCount: null },
      });
    default:
      answer satisfies never;
      return panic("Unknown folder diff outcome");
  }
};

const toolGrantMethods = (db: DesktopRunnerDb) => ({
  /** Record the stella call an approval card is about to ask about. */
  recordAskedCall: async (options: Parameters<typeof recordAskedCall>[1]) =>
    await Result.tryPromise({
      try: async () => await recordAskedCall(db, options),
      catch: toDatabaseError,
    }),
  /** Whether the run may make this call now; a grant for it is used up. */
  admitRunCall: async (options: Parameters<typeof admitRunCall>[1]) =>
    await Result.tryPromise({
      try: async () => await admitRunCall(db, options),
      catch: toDatabaseError,
    }),
});

type WithoutNow<TOptions> = Omit<TOptions, "now">;

/** A run's changes to its open document, made by the page that shows it. */
const documentCallMethods = (db: DesktopRunnerDb, now: () => Date) => {
  const guarded = async <T>(run: () => Promise<T>) =>
    await Result.tryPromise({ try: run, catch: toDatabaseError });
  return {
    readRunDocument: async (options: Parameters<typeof readRunDocument>[1]) =>
      await guarded(async () => await readRunDocument(db, options)),
    openDocumentCall: async (
      options: WithoutNow<Parameters<typeof openDocumentCall>[1]>,
    ) =>
      await guarded(
        async () => await openDocumentCall(db, { ...options, now }),
      ),
    readDocumentCall: async (options: Parameters<typeof readDocumentCall>[1]) =>
      await guarded(async () => await readDocumentCall(db, options)),
    closeUnclaimedDocumentCall: async (callId: string) =>
      await guarded(
        async () =>
          await closeUnclaimedDocumentCall(db, { callId, now: now() }),
      ),
    closeLeftBehindDocumentCall: async (callId: string) =>
      await guarded(
        async () =>
          await closeLeftBehindDocumentCall(db, { callId, now: now() }),
      ),
    readPlacedSuggestions: async (
      options: Parameters<typeof readPlacedSuggestions>[1],
    ) => await guarded(async () => await readPlacedSuggestions(db, options)),
    listOpenDocumentCalls: async (runId: string) =>
      await guarded(
        async () => await listOpenDocumentCalls(db, { runId, now: now() }),
      ),
    claimDocumentCall: async (
      options: WithoutNow<Parameters<typeof claimDocumentCall>[1]>,
    ) =>
      await guarded(
        async () => await claimDocumentCall(db, { ...options, now }),
      ),
    declineDocumentCall: async (
      options: Parameters<typeof declineDocumentCall>[1],
    ) => await guarded(async () => await declineDocumentCall(db, options)),
    answerDocumentCall: async (
      options: WithoutNow<Parameters<typeof answerDocumentCall>[1]>,
    ) =>
      await guarded(
        async () => await answerDocumentCall(db, { ...options, now: now() }),
      ),
  };
};

export const createDesktopRunnerControl = ({
  db,
  doorbell,
  now = () => new Date(),
  timing,
  limits,
  requestFolderDiff,
}: ControlOptions) => {
  const deps: ControlDeps = {
    db,
    doorbell,
    now,
    timing: { ...DESKTOP_RUNNER_TIMING, ...timing },
    limits: { ...DESKTOP_RUNNER_LIMITS, ...limits },
    requestFolderDiff,
  };
  return {
    pickDesktop: async (options: PickDesktopOptions) =>
      await pickDesktop(deps, options),
    startRun: async (input: StartLocalRunInput) => await startRun(deps, input),
    /**
     * Start a completion run on the member's computer, which must report the
     * harness ready with `completion`. Its answer is read from the run's
     * messages; a run not accepted within `completionAcceptMs` ends as lost.
     */
    startCompletionRun: async (input: StartCompletionRunInput) =>
      await startCompletionRun(deps, input),
    /**
     * Let runs work in a folder linked on one of the member's computers,
     * recording its audit event in the same transaction. `false` when that
     * computer does not report the folder.
     */
    approveLinkedFolder: async (options: {
      owner: RunOwner;
      desktopId: string;
      linkId: string;
      recordAuditEvent: AuditRecorder;
    }): Promise<Result<boolean, DatabaseError>> =>
      await Result.tryPromise({
        try: async () => await approveLinkedFolder(db, options),
        catch: toDatabaseError,
      }),
    /** Add a user message to a running run; idempotent on `inputId`. */
    sendInput: async ({
      owner,
      runId,
      inputId,
      message,
    }: RunOptions & { inputId: string; message: RunInput["message"] }) =>
      await queue(deps, owner, {
        type: DESKTOP_RUNNER_SERVER_MESSAGE.runInput,
        runId,
        inputId,
        message,
      }),
    /**
     * Steer chat turn `chat.turnId` with `text`: hand it to the turn's run
     * when its harness reports `steer`; idempotent on `inputId`. `queued`
     * means the computer will say on the run's stream whether it took it.
     */
    steerChatTurn: async (options: SteerChatTurnOptions) =>
      await steerChatTurn(deps, options),
    /** Whether the chat turn takes a message mid-turn (`ChatTurnSteering`). */
    readChatTurnSteering: async (options: ChatTurnRunOptions) =>
      await readChatTurnSteering(deps, options),
    /** The text the owner's run was steered with under `inputId`. */
    readRunInputText: async (options: RunInputTextOptions) =>
      await readSteeredText(deps, options),
    /** Answer an approval the run requested; idempotent on `requestId`. */
    answerApproval: async ({
      owner,
      runId,
      requestId,
      decision,
    }: RunOptions & {
      requestId: string;
      decision: RunApproval["decision"];
    }) =>
      await queue(deps, owner, {
        type: DESKTOP_RUNNER_SERVER_MESSAGE.runApproval,
        runId,
        requestId,
        decision,
      }),
    /**
     * Answer a blocking question the run asked, keyed by question id;
     * idempotent on `requestId`. The answers are stored sealed.
     */
    answerQuestion: async ({
      owner,
      runId,
      requestId,
      answers,
    }: RunOptions & {
      requestId: string;
      answers: RunAnswerMessage["answers"];
    }) =>
      await queue(deps, owner, {
        type: DESKTOP_RUNNER_SERVER_MESSAGE.runAnswer,
        runId,
        requestId,
        answers,
      }),
    /**
     * Send the member's website approvals as they stand now to each of their
     * open runs; call after a change to them committed.
     */
    pushSiteGrants: async (options: { owner: RunOwner }) =>
      await pushSiteGrants(deps, options),
    /** Stop the current turn; the run stays open. */
    interruptRun: async ({ owner, runId }: RunOptions) =>
      await queue(deps, owner, {
        type: DESKTOP_RUNNER_SERVER_MESSAGE.runInterrupt,
        runId,
      }),
    /** End the run; a computer that is away receives it when it reconnects. */
    cancelRun: async ({ owner, runId }: RunOptions) =>
      await queue(deps, owner, {
        type: DESKTOP_RUNNER_SERVER_MESSAGE.runCancel,
        runId,
      }),
    readRun: async ({
      owner,
      runId,
    }: RunOptions): Promise<
      Result<DesktopRunnerRunView | null, DatabaseError>
    > =>
      await Result.tryPromise({
        try: async () => await readRun(db, { owner, runId }),
        catch: toDatabaseError,
      }),
    /** The chat thread of the owner's run that is still going. */
    readOpenRunChatThread: async (
      options: RunOptions,
    ): Promise<Result<SafeId<"chatThread"> | null, DatabaseError>> =>
      await Result.tryPromise({
        try: async () => await readOpenRunChatThread(db, options),
        catch: toDatabaseError,
      }),
    /** A file a run reported, if it is the owner's and in this thread. */
    readRunOutputFile: async (
      options: Parameters<typeof readRunOutputFile>[1],
    ) =>
      await Result.tryPromise({
        try: async () => await readRunOutputFile(db, options),
        catch: toDatabaseError,
      }),
    ...stepContentControl(db),
    /** Record what the server answered the run for a tool an app presents. */
    recordAppCall: async (options: Parameters<typeof recordAppCall>[1]) =>
      await Result.tryPromise({
        try: async () => await recordAppCall(db, options),
        catch: toDatabaseError,
      }),
    /** The server's answer for a call the run reported, paired with it once. */
    pairAppCall: async (options: Parameters<typeof pairAppCall>[1]) =>
      await Result.tryPromise({
        try: async () => await pairAppCall(db, options),
        catch: toDatabaseError,
      }),
    ...toolGrantMethods(db),
    ...documentCallMethods(db, now),
    /** How many completion runs of the member are still open. */
    countOpenCompletionRuns: async ({
      owner,
    }: {
      owner: RunOwner;
    }): Promise<Result<number, DatabaseError>> =>
      await Result.tryPromise({
        try: async () => await countOpenCompletionRuns(db, owner),
        catch: toDatabaseError,
      }),
    /** The run's stored messages after `afterSeq`, in sequence order. */
    readEvents: async (options: ReadEventsOptions) =>
      await readEvents(deps, options),
    /**
     * The member's computers and what their harnesses last reported. A
     * computer counts as connected only while its socket is fresh, the same
     * rule `pickDesktop` routes by.
     */
    readMemberRunners: async ({
      owner,
    }: {
      owner: RunOwner;
    }): Promise<Result<MemberRunner[], DatabaseError>> => {
      const freshSince = seenSince(deps);
      const read = await Result.tryPromise({
        try: async () =>
          await readMemberRunners(db, {
            owner,
            limit: deps.limits.maxRunnersPerAccount,
          }),
        catch: toDatabaseError,
      });
      return read.map((items) =>
        items.map((item) => ({
          ...item,
          connected: item.connected && item.lastSeenAt >= freshSince,
        })),
      );
    },
    /**
     * What the chat's runs left running in the background on the member's
     * computers, counted only for a computer whose socket is fresh, the
     * same rule `readMemberRunners` uses.
     */
    readBackgroundTasks: async (options: BackgroundTasksOptions) =>
      await readBackgroundTasks(deps, options),
    /**
     * End what the chat's runs left running in the background, on every
     * computer that can be asked; idempotent while it is being ended. The
     * answer is what `readBackgroundTasks` reads now: the count stays until
     * the computer says the work is gone.
     */
    stopBackgroundTasks: async (options: BackgroundTasksOptions) =>
      await stopBackgroundTasks(deps, options),
    /** How a thread's next turn on this computer continues its session. */
    readChatRunSession: async (
      options: Parameters<typeof readChatRunSession>[1],
    ): Promise<Result<ChatRunSession, DatabaseError>> =>
      await Result.tryPromise({
        try: async () => await readChatRunSession(db, options),
        catch: toDatabaseError,
      }),
    ...requestReads(db),
    /** The run a handed-over chat turn reads on (`readHandedOverChatRun`). */
    readHandedOverChatRun: async (
      options: Parameters<typeof readHandedOverChatRun>[1],
    ): Promise<Result<HandedOverChatRun | null, DatabaseError>> =>
      await Result.tryPromise({
        try: async () => await readHandedOverChatRun(db, options),
        catch: toDatabaseError,
      }),
    /** Undo the file changes made on the computer since the message. */
    requestFolderRestore: async (options: MessageRestoreOptions) =>
      await requestRestore(deps, options),
    /**
     * What an edit from the message does on the computer, and its undo;
     * `null` for a message that is not the member's. When `includeDiff` is
     * true and files are available, asks the computer for a count-only diff
     * (no file names, paths, or sizes).
     */
    readFolderRestore: async (options: ReadFolderRestoreOptions) =>
      await readFolderRestoreWithDiff(deps, options),
    /** Record how far a chat turn read the run; it only moves forward. */
    recordChatReadSeq: async (
      options: Parameters<typeof recordChatReadSeq>[1],
    ): Promise<Result<void, DatabaseError>> =>
      await Result.tryPromise({
        try: async () => {
          await recordChatReadSeq(db, options);
        },
        catch: toDatabaseError,
      }),
  };
};

export type DesktopRunnerControl = ReturnType<
  typeof createDesktopRunnerControl
>;
