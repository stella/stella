import { panic } from "better-result";
import {
  and,
  type AnyColumn,
  asc,
  desc,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  max,
  ne,
  not,
  notExists,
  or,
  type SQL,
  sql,
  type SQLWrapper,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import * as v from "valibot";

import type { AgentHarness } from "@stll/api-contract/agent-harness";
import { apiDateTimeSchema } from "@stll/api-contract/api-date";
import { BROWSER_SITE_GRANTS_MAX } from "@stll/api-contract/browser-site-grants";
import {
  CHAT_BACKGROUND_STOP_CONFIRM_MS,
  type ChatBackgroundTasks,
} from "@stll/api-contract/chat-background-tasks";
import type { ChatLocalRunDocument } from "@stll/api-contract/chat-local-run-document-call";
import {
  DESKTOP_RUNNER_REQUEST_EVENT,
  type DesktopRunnerRequestEvent,
  desktopRunnerRequestEventSchema,
} from "@stll/api-contract/chat-local-run-request";
import {
  DESKTOP_RUNNER_DESKTOP_MESSAGE,
  DESKTOP_RUNNER_HARNESS_STATE,
  DESKTOP_RUNNER_MAX_BACKGROUND_TASKS,
  DESKTOP_RUNNER_SERVER_MESSAGE,
  type DesktopRunnerApprovalMode,
  type DesktopRunnerCapability,
  type DesktopRunnerDesktopMessage,
  type DesktopRunnerHarnessCapability,
  type DesktopRunnerHarnessReport,
  desktopRunnerHarnessReportSchema,
  type DesktopRunnerLimits,
  type DesktopRunnerLinkedFolder,
  desktopRunnerLinkedFolderSchema,
  type DesktopRunnerNetworkPolicy,
  type DesktopRunnerReasoningEffort,
  desktopRunnerServerMessageSchema,
  type DesktopRunnerSessionLossReason,
  isDesktopRunnerCapability,
  networkAllowsApprovals,
  takesDesktopRunnerNetwork,
} from "@stll/api-contract/desktop-runner";

import { lifecycleIn } from "@/api/db/literal-comparison";
import { anyOf } from "@/api/db/predicates";
import {
  chatBrowserSiteGrants,
  chatMessageRevisions,
  chatMessages,
  chatThreads,
  chatTurns,
  desktopRunnerCommands,
  desktopRunnerEvents,
  desktopRunnerRuns,
  desktopRunners,
  userFiles,
} from "@/api/db/schema";
import type { RootDatabase, Transaction } from "@/api/db/types";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  type AuditRecorder,
} from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { CHAT_TURN_RUN_ENDING_STATUSES } from "@/api/lib/chat/turn-status";
import {
  withAggregateLock,
  withAggregateTransaction,
  withSkipLockedBatch,
} from "@/api/lib/db/aggregate-lock";
import { readBounded } from "@/api/lib/db/read-bounded";
import {
  transitionLifecycle,
  transitionLifecycleBatch,
} from "@/api/lib/db/transitions";
import type { AskedHashes } from "@/api/lib/desktop-runner/asked-calls";
import {
  openedSessionOf,
  questionPauseOf,
} from "@/api/lib/desktop-runner/chunk";
import {
  carryFolderRestoreNotes,
  expireFolderRestoresOfKeys,
  hasPendingFolderRestore,
  hasUnnotedFolderRestore,
  markFolderRestoreNotesTold,
  mayHaveReachedComputer,
} from "@/api/lib/desktop-runner/folder-restores";
import { runReachesItsMattersSql } from "@/api/lib/desktop-runner/run-matters";
import type {
  MaskedRunMessage,
  SequencedRunMessage,
  StoredRunMessage,
} from "@/api/lib/desktop-runner/run-output-mask";
import { DESKTOP_RUNNER_RUN_TRANSITIONS } from "@/api/lib/desktop-runner/run-transitions";
import {
  DESKTOP_RUNNER_LEASED_RUN_STATES,
  DESKTOP_RUNNER_OPEN_RUN_STATES,
  type DesktopRunnerAccessLoss,
  type DesktopRunnerCommandKind,
  type DesktopRunnerEventType,
  type DesktopRunnerLostReason,
  type DesktopRunnerRunState,
} from "@/api/lib/desktop-runner/states";
import {
  announcedAwaitedSteps,
  recordAwaitedSteps,
} from "@/api/lib/desktop-runner/step-contents";
import { approveToolGrant } from "@/api/lib/desktop-runner/tool-grants";
import {
  brandPersistedChatThreadId,
  brandPersistedWorkspaceId,
} from "@/api/lib/safe-id-boundaries";
import type { AgentRunKind } from "@/api/mcp/agent-run-token";

/**
 * The gateway's persistence. Postgres is the truth for what a desktop holds:
 * a socket's memory only caches it, so any API task can take over a desktop
 * after a reconnect. Every write is conditional on the state it expects, so a
 * retried or raced call converges instead of applying twice.
 */
export type DesktopRunnerDb = Pick<
  RootDatabase,
  "select" | "insert" | "update" | "transaction"
>;

/** Who a socket belongs to: the credential's account and the device key. */
export type RunnerBinding = {
  readonly userId: SafeId<"user">;
  readonly organizationId: SafeId<"organization">;
  readonly desktopId: string;
  readonly deviceJkt: string;
  /** The credential that opened the socket; every heartbeat re-checks it. */
  readonly keyId: string;
};

/** One installation under one device key, whichever credential opened it. */
export type RunnerIdentity = Omit<RunnerBinding, "keyId">;

const runner = desktopRunners;
const runs = desktopRunnerRuns;

/** A runner row is one installation under one device key. */
const runnerKey = ({
  userId,
  organizationId,
  desktopId,
  deviceJkt,
}: RunnerIdentity) =>
  and(
    eq(runner.userId, userId),
    eq(runner.organizationId, organizationId),
    eq(runner.desktopId, desktopId),
    eq(runner.deviceJkt, deviceJkt),
  );

/** A run belongs to a socket only through the same desktop and device key. */
const boundTo = ({
  userId,
  organizationId,
  desktopId,
  deviceJkt,
}: RunnerIdentity) =>
  and(
    eq(runs.userId, userId),
    eq(runs.organizationId, organizationId),
    eq(runs.desktopId, desktopId),
    eq(runs.deviceJkt, deviceJkt),
  );

const leaseUntil = (now: Date, leaseMs: number) =>
  new Date(now.getTime() + leaseMs);

/** Every condition must hold; a run write is always bound to its socket. */
const guarded = (...conditions: (SQL | undefined)[]): SQL => {
  // `and` leaves out a missing condition, which would widen the write.
  const all = conditions.includes(undefined) ? undefined : and(...conditions);
  return all ?? panic("A desktop runner write needs its conditions");
};

/** Records the moment a run was accepted, keeping the first one. */
const acceptedNow = (now: Date) =>
  sql`coalesce(${runs.acceptedAt}, ${now}::timestamptz)`;

// Run states are socket bookkeeping; the caller that starts a run audits it.
const skipRunAudit = async () => await Promise.resolve();

type LoseRunsOptions = {
  ids: readonly string[];
  /** The runner the runs are bound to. */
  of: SQL | undefined;
  lostReason: DesktopRunnerLostReason;
  now: Date;
};

/** End those of `ids` still open as lost, with why; returns the ended ones. */
const loseRuns = async (
  tx: Transaction,
  { ids, of, lostReason, now }: LoseRunsOptions,
) =>
  await transitionLifecycleBatch({
    tx,
    spec: DESKTOP_RUNNER_RUN_TRANSITIONS,
    ids,
    moves: { state: { from: DESKTOP_RUNNER_OPEN_RUN_STATES, to: "lost" } },
    guard: guarded(of),
    set: { lostReason, updatedAt: now },
    recordTransitionAuditEvent: skipRunAudit,
  });

/** `hello` lists at most this many held runs, by the wire contract. */
const MAX_HELD_RUNS = 64;

const harnessReportsSchema = v.array(desktopRunnerHarnessReportSchema);

/** Reports are validated before they are stored; a stored one that fails is corruption. */
const storedHarnessReports = (value: unknown): DesktopRunnerHarnessReport[] => {
  const parsed = v.safeParse(harnessReportsSchema, value);
  return parsed.success
    ? parsed.output
    : panic("A stored desktop runner harness report no longer validates");
};

const linkedFoldersSchema = v.array(desktopRunnerLinkedFolderSchema);

/** Runs of one socket with work in the background, at most; as many as it may hold. */
const MAX_BACKGROUND_RUNS = MAX_HELD_RUNS;

const backgroundTasksSchema = v.pipe(
  v.record(
    v.string(),
    v.pipe(
      v.number(),
      v.integer(),
      v.minValue(1),
      v.maxValue(DESKTOP_RUNNER_MAX_BACKGROUND_TASKS),
    ),
  ),
  v.check(
    (counts) => Object.keys(counts).length <= MAX_BACKGROUND_RUNS,
    "Too many runs with background work",
  ),
);

const storedBackgroundTasks = (value: unknown): Record<string, number> => {
  const parsed = v.safeParse(backgroundTasksSchema, value);
  return parsed.success
    ? parsed.output
    : panic("Stored desktop runner background counts no longer validate");
};

/** A stop asked for after this may still be answered in time. */
const backgroundStopsSince = (now: Date) =>
  new Date(now.getTime() - CHAT_BACKGROUND_STOP_CONFIRM_MS);

const backgroundStopsSchema = v.pipe(
  v.record(v.string(), apiDateTimeSchema),
  v.check(
    (stops) => Object.keys(stops).length <= MAX_BACKGROUND_RUNS,
    "Too many runs with a background stop",
  ),
);

const storedBackgroundStops = (value: unknown): Record<string, string> => {
  const parsed = v.safeParse(backgroundStopsSchema, value);
  return parsed.success
    ? parsed.output
    : panic("Stored desktop runner background stops no longer validate");
};

/** Of the stops the member asked for, those that can be answered in time. */
const answerableBackgroundStops = (stops: unknown, now: Date) => {
  const since = backgroundStopsSince(now).getTime();
  return Object.fromEntries(
    Object.entries(storedBackgroundStops(stops)).filter(
      ([, askedAt]) => new Date(askedAt).getTime() >= since,
    ),
  );
};

type CarriedBackgroundOptions = {
  tasks: unknown;
  stops: unknown;
  hello: HelloMessage;
  now: Date;
};

/**
 * What a new socket keeps of the background work an earlier one reported. A
 * count the computer no longer holds must not linger, so only the runs the
 * member asked to stop within the time a computer has to answer: the stop is
 * sent again, and the computer answers it with a count for every such run, 0
 * for one it no longer holds.
 */
const carriedBackground = ({
  tasks,
  stops,
  hello,
  now,
}: CarriedBackgroundOptions) => {
  if (!hello.capabilities.includes("background_stop")) {
    return { backgroundTasks: {}, backgroundStops: {} };
  }
  const backgroundStops = answerableBackgroundStops(stops, now);
  return {
    backgroundTasks: Object.fromEntries(
      Object.entries(storedBackgroundTasks(tasks)).filter(
        ([runId]) => runId in backgroundStops,
      ),
    ),
    backgroundStops,
  };
};

/** Linked folders are validated before they are stored, like reports. */
const storedLinkedFolders = (value: unknown): DesktopRunnerLinkedFolder[] => {
  const parsed = v.safeParse(linkedFoldersSchema, value);
  return parsed.success
    ? parsed.output
    : panic("A stored desktop runner linked folder no longer validates");
};

/**
 * The approvals a computer's linked folders keep: only of folders it still
 * reports. A folder unlinked and linked again has a new id and is asked
 * about again.
 */
const keptFolderApprovals = (folders: readonly DesktopRunnerLinkedFolder[]) =>
  sql`ARRAY(SELECT approved FROM unnest(${runner.approvedFolderIds}) AS approved WHERE approved::text IN (SELECT jsonb_array_elements(${JSON.stringify(folders)}::text::jsonb) ->> 'id'))::uuid[]`;

type HelloMessage = Extract<
  DesktopRunnerDesktopMessage,
  { type: typeof DESKTOP_RUNNER_DESKTOP_MESSAGE.hello }
>;

type ClaimSessionOptions = {
  binding: RunnerBinding;
  sessionId: string;
  instanceId: string;
  hello: HelloMessage;
  now: Date;
  leaseMs: number;
  limits: Pick<DesktopRunnerLimits, "maxRunnersPerAccount">;
};

/** Only a run a chat turn started has a chat; a second opinion has none. */
const tokenKindOf = (chatThreadId: string | null): AgentRunKind =>
  chatThreadId === null ? "standalone" : "desktop_chat";

type HeldRun = {
  readonly runId: string;
  readonly kind: typeof desktopRunnerRuns.$inferSelect.kind;
  readonly state: DesktopRunnerRunState;
  readonly ackSeq: number;
  readonly tokenKind: AgentRunKind;
  readonly workspaceIds: readonly SafeId<"workspace">[];
};

type ClaimSessionResult =
  | {
      type: "claimed";
      /** The socket this one replaces, to be told it is no longer current. */
      previous: { sessionId: string; instanceId: string } | null;
      /** Sockets of the keys this claim retired, to be told at once. */
      retired: RunHolder[];
      /** The runs the desktop listed that are bound to it, after reconciling. */
      held: HeldRun[];
      /**
       * The runner held background counts of an earlier socket, which this
       * claim cleared: the computer reports the live ones again.
       */
      clearedBackgroundTasks: boolean;
    }
  /** The account holds its maximum of installations and none could go. */
  | { type: "too_many_runners" }
  /** A newer key of the account replaced this one on the installation. */
  | { type: "retired" };

type AccountScope = Pick<RunnerBinding, "userId" | "organizationId">;

/** The account's installations; a retired key holds no place. */
const countRunners = async (tx: Transaction, scope: AccountScope) =>
  (
    await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(runner)
      .where(
        and(
          eq(runner.userId, scope.userId),
          eq(runner.organizationId, scope.organizationId),
          ne(runner.connection, "retired"),
        ),
      )
  ).at(0)?.count ?? 0;

/**
 * Remove up to `count` of the account's disconnected installations that hold
 * no open run, least recently seen first; their ended runs go with them.
 */
const evictIdleRunners = async (
  tx: Transaction,
  scope: AccountScope,
  count: number,
) => {
  // audit: skip - runner socket bookkeeping; the run's caller audits the work
  await tx.execute(sql`
    DELETE FROM ${runner}
    WHERE (${runner.userId}, ${runner.organizationId}, ${runner.desktopId}, ${runner.deviceJkt}) IN (
      SELECT idle.user_id, idle.organization_id, idle.desktop_id, idle.device_jkt
      FROM ${runner} AS idle
      WHERE idle.user_id = ${scope.userId}
        AND idle.organization_id = ${scope.organizationId}
        AND idle.connection = 'disconnected'
        AND NOT EXISTS (
          SELECT 1 FROM ${runs} AS held
          WHERE held.user_id = idle.user_id
            AND held.organization_id = idle.organization_id
            AND held.desktop_id = idle.desktop_id
            AND held.device_jkt = idle.device_jkt
            AND held.state IN (${sql.join(
              DESKTOP_RUNNER_OPEN_RUN_STATES.map((state) => sql`${state}`),
              sql`, `,
            )})
        )
      ORDER BY idle.last_seen_at ASC
      LIMIT ${count}
    )`);
};

/**
 * The account's other device keys naming this installation, retired once a
 * socket claims it under a new key (a relink). A retired key is never routed
 * to again, its socket is superseded at its next heartbeat, and it can never
 * claim the installation back. Its open runs end at once: the installation
 * id is the desktop's own claim, so no run moves to the claiming key, whose
 * socket would then receive another computer's work. A run no computer
 * accepted ends as not reached; an accepted one as ended by the relink,
 * since the new key can never continue it. Its folder restores expire, so
 * none blocks the thread. Another account naming the installation is never
 * touched.
 */
const retireEarlierDeviceKeys = async (
  tx: Transaction,
  binding: RunnerBinding,
  now: Date,
): Promise<RunHolder[]> => {
  // audit: skip - runner socket bookkeeping; the run's caller audits the work
  const retired = await tx
    .update(runner)
    .set({ connection: "retired" })
    .where(
      and(
        eq(runner.userId, binding.userId),
        eq(runner.organizationId, binding.organizationId),
        eq(runner.desktopId, binding.desktopId),
        ne(runner.deviceJkt, binding.deviceJkt),
        ne(runner.connection, "retired"),
      ),
    )
    .returning({
      deviceJkt: runner.deviceJkt,
      sessionId: runner.sessionId,
      instanceId: runner.instanceId,
    });
  if (retired.length === 0) {
    return [];
  }
  const deviceJkts = retired.map(({ deviceJkt }) => deviceJkt);
  const ofRetired = and(
    eq(runs.userId, binding.userId),
    eq(runs.organizationId, binding.organizationId),
    eq(runs.desktopId, binding.desktopId),
    inArray(runs.deviceJkt, deviceJkts),
  );
  // An account holds few installations and keys, each with few open runs.
  const open = await tx
    .select({ runId: runs.runId, deliveredAt: runs.deliveredAt })
    .from(runs)
    .where(and(ofRetired, inArray(runs.state, DESKTOP_RUNNER_OPEN_RUN_STATES)));
  // A run written to the old key's socket may have started on the computer
  // before the relink: sending it again is what the member can do.
  for (const [lostReason, ids] of [
    ["not_reached", open.filter(({ deliveredAt }) => deliveredAt === null)],
    [
      "computer_relinked",
      open.filter(({ deliveredAt }) => deliveredAt !== null),
    ],
  ] as const) {
    await loseRuns(tx, {
      ids: ids.map(({ runId }) => runId),
      of: ofRetired,
      lostReason,
      now,
    });
  }
  await expireFolderRestoresOfKeys(tx, {
    owner: binding,
    desktopId: binding.desktopId,
    deviceJkts,
    now,
  });
  // The sockets still open under a retired key, to be told at once.
  return retired.map(({ sessionId, instanceId }) => ({
    sessionId,
    instanceId,
  }));
};

/**
 * Make this socket the desktop's current one and reconcile its runs with what
 * the desktop says it holds: a held open run is running again, an unaccepted
 * one it does not hold is offered again, and an accepted one it does not hold
 * is lost.
 */
export const claimRunnerSession = async (
  db: DesktopRunnerDb,
  {
    binding,
    sessionId,
    instanceId,
    hello,
    now,
    leaseMs,
    limits,
  }: ClaimSessionOptions,
): Promise<ClaimSessionResult> =>
  await withAggregateTransaction(db, async (tx) => {
    // Claims of one account are serialized before the current session is
    // read, so overlapping claims for one runner each see the earlier claim's
    // committed session as `previous`. Admissions stay serialized from the
    // count through the insert, so concurrent new installations never pass
    // the cap together.
    await withAggregateLock({
      aggregate: "desktopRunnerCapacity",
      id: { organizationId: binding.organizationId, userId: binding.userId },
      tx,
    });
    const [existing] = await tx
      .select({
        sessionId: runner.sessionId,
        instanceId: runner.instanceId,
        connection: runner.connection,
        backgroundTasks: runner.backgroundTasks,
        backgroundStops: runner.backgroundStops,
      })
      .from(runner)
      .where(runnerKey(binding))
      .limit(1);
    if (existing?.connection === "retired") {
      return { type: "retired" };
    }
    // Before the cap is read: the keys a relink replaces hold no place.
    const retired = await retireEarlierDeviceKeys(tx, binding, now);
    if (existing === undefined) {
      const registered = await countRunners(tx, binding);
      if (registered >= limits.maxRunnersPerAccount) {
        await evictIdleRunners(
          tx,
          binding,
          registered - limits.maxRunnersPerAccount + 1,
        );
        if ((await countRunners(tx, binding)) >= limits.maxRunnersPerAccount) {
          return { type: "too_many_runners" };
        }
      }
    }
    const values = {
      keyId: binding.keyId,
      sessionId,
      instanceId,
      connection: "connected" as const,
      protocol: hello.protocol,
      appVersion: hello.appVersion,
      sidecarVersion: hello.sidecarVersion,
      harnesses: hello.harnesses,
      linkedFolders: hello.linkedFolders,
      capabilities: hello.capabilities,
      // What ran in the background before this socket is reported again
      // after `welcome`.
      ...carriedBackground({
        tasks: existing?.backgroundTasks ?? {},
        stops: existing?.backgroundStops ?? {},
        hello,
        now,
      }),
      connectedAt: now,
      lastSeenAt: now,
    };
    // audit: skip - runner socket bookkeeping; the run's caller audits the work
    await tx
      .insert(runner)
      .values({
        userId: binding.userId,
        organizationId: binding.organizationId,
        desktopId: binding.desktopId,
        deviceJkt: binding.deviceJkt,
        ...values,
      })
      .onConflictDoUpdate({
        target: [
          runner.userId,
          runner.organizationId,
          runner.desktopId,
          runner.deviceJkt,
        ],
        set: values,
      });
    const heldIds = new Set(hello.activeRuns.map(({ runId }) => runId));
    const openIds = (
      await tx
        .select({ runId: runs.runId })
        .from(runs)
        .where(
          and(
            boundTo(binding),
            inArray(runs.state, DESKTOP_RUNNER_OPEN_RUN_STATES),
          ),
        )
    ).map(({ runId }) => runId);
    const stillHeld = openIds.filter((runId) => heldIds.has(runId));
    const away = openIds.filter((runId) => !heldIds.has(runId));
    const lease = leaseUntil(now, leaseMs);
    await transitionLifecycleBatch({
      tx,
      spec: DESKTOP_RUNNER_RUN_TRANSITIONS,
      ids: stillHeld,
      moves: { state: { from: DESKTOP_RUNNER_OPEN_RUN_STATES, to: "running" } },
      guard: guarded(boundTo(binding)),
      set: {
        acceptedAt: acceptedNow(now),
        leaseExpiresAt: lease,
        updatedAt: now,
      },
      recordTransitionAuditEvent: skipRunAudit,
    });
    await transitionLifecycleBatch({
      tx,
      spec: DESKTOP_RUNNER_RUN_TRANSITIONS,
      ids: away,
      moves: {
        state: { from: ["assigned", "waiting_for_computer"], to: "assigned" },
      },
      guard: guarded(boundTo(binding), isNull(runs.acceptedAt)),
      set: { leaseExpiresAt: lease, updatedAt: now },
      recordTransitionAuditEvent: skipRunAudit,
    });
    await transitionLifecycleBatch({
      tx,
      spec: DESKTOP_RUNNER_RUN_TRANSITIONS,
      ids: away,
      moves: {
        state: { from: ["running", "waiting_for_computer"], to: "lost" },
      },
      guard: guarded(boundTo(binding), isNotNull(runs.acceptedAt)),
      set: { updatedAt: now },
      recordTransitionAuditEvent: skipRunAudit,
    });
    // `hello` lists at most MAX_HELD_RUNS runs, so the read is bounded by them.
    const heldRead = await readBounded(
      tx
        .select({
          runId: runs.runId,
          kind: runs.kind,
          state: runs.state,
          ackSeq: runs.ackSeq,
          chatThreadId: runs.chatThreadId,
          workspaceIds: runs.workspaceIds,
        })
        .from(runs)
        .where(
          and(
            boundTo(binding),
            inArray(runs.runId, [...heldIds]),
            // An ended run is left out of `welcome`, so the desktop drops it.
            inArray(runs.state, DESKTOP_RUNNER_OPEN_RUN_STATES),
          ),
        )
        .orderBy(asc(runs.runId)),
      MAX_HELD_RUNS,
    );
    const held =
      heldRead.type === "complete"
        ? heldRead.rows
        : panic("A hello lists more runs than the contract allows");
    return {
      type: "claimed",
      previous:
        existing === undefined ||
        existing.connection === "disconnected" ||
        existing.sessionId === sessionId
          ? null
          : { sessionId: existing.sessionId, instanceId: existing.instanceId },
      retired,
      held: held.map(({ chatThreadId, ...row }) => ({
        ...row,
        tokenKind: tokenKindOf(chatThreadId),
        workspaceIds: row.workspaceIds.map(brandPersistedWorkspaceId),
      })),
      clearedBackgroundTasks:
        existing !== undefined &&
        Object.keys(storedBackgroundTasks(existing.backgroundTasks)).length > 0,
    };
  });

type SessionOptions = { binding: RunnerBinding; sessionId: string };

/** The update shape both the owner transaction and the auth cleanup steps offer. */
type RunnerReleaseTransaction = {
  update: (table: typeof desktopRunners) => {
    set: (values: { connection: "disconnected" }) => {
      where: (condition: SQL | undefined) => PromiseLike<unknown>;
    };
  };
};

type RevokedRunnerScope =
  /** Access ended for the account, in one organization or in every one. */
  | {
      readonly userId: SafeId<"user">;
      readonly organizationId?: SafeId<"organization">;
      readonly keyId?: never;
    }
  /** One credential was revoked: only the runners it opened. */
  | {
      readonly userId: SafeId<"user">;
      readonly organizationId: SafeId<"organization">;
      readonly keyId: string;
    };

/**
 * A credential was revoked: its runners stop taking runs at once, and each
 * open socket closes at its next heartbeat, which re-checks the credential.
 * Their open runs end once the revocation committed (`run-access.ts`): this
 * runs in the revocation's own transaction, which holds other locks than the
 * account's capacity lock that ending a run takes.
 * Runners another credential opened stay connected, even on the same device
 * key.
 */
export const releaseRevokedRunners = async (
  tx: RunnerReleaseTransaction,
  { userId, organizationId, keyId }: RevokedRunnerScope,
) => {
  // audit: skip - the revocation that calls this records its own audit event
  await tx
    .update(desktopRunners)
    .set({ connection: "disconnected" })
    .where(
      and(
        eq(runner.userId, userId),
        organizationId === undefined
          ? undefined
          : eq(runner.organizationId, organizationId),
        keyId === undefined ? undefined : eq(runner.keyId, keyId),
        // A retired key stays retired.
        ne(runner.connection, "retired"),
      ),
    );
};

type EndRunnersAccessOptions = {
  runners: readonly RunnerIdentity[];
  loss: DesktopRunnerAccessLoss;
  now: Date;
};

/**
 * End every open run of computers whose access ended for the same reason, in
 * whatever state each run is, and disconnect those computers so nothing more
 * is routed to them. Returns the runs that ended, and their latest sockets:
 * rung, each closes with why (`session.ts`).
 */
export const endRunnersAccess = async (
  tx: Transaction,
  { runners: identities, loss, now }: EndRunnersAccessOptions,
): Promise<{ runIds: string[]; holders: RunHolder[] }> => {
  if (identities.length === 0) {
    return { runIds: [], holders: [] };
  }
  const ofRunners = anyOf(identities.map(boundTo));
  const open = await tx
    .select({ runId: runs.runId })
    .from(runs)
    .where(and(ofRunners, inArray(runs.state, DESKTOP_RUNNER_OPEN_RUN_STATES)));
  const runIds = await loseRuns(tx, {
    ids: open.map(({ runId }) => runId),
    of: ofRunners,
    lostReason: loss,
    now,
  });
  // audit: skip - runner socket bookkeeping; what ended the access audits itself
  const holders = await tx
    .update(runner)
    .set({ connection: "disconnected" })
    .where(
      guarded(
        anyOf(identities.map(runnerKey)),
        ne(runner.connection, "retired"),
      ),
    )
    .returning({
      sessionId: runner.sessionId,
      instanceId: runner.instanceId,
    });
  return { runIds, holders };
};

type EndRunsWithoutMattersOptions = {
  owner: RunOwner;
  now: Date;
};

/**
 * End the open runs of one account that hold a matter the member no longer
 * reaches, in whatever state each run is. Its other runs and its computers
 * stay. Returns the runs that ended, and the connected sockets that may hold
 * them: rung, each cancels them (`session.ts`).
 */
export const endRunsWithoutMatters = async (
  tx: Transaction,
  { owner, now }: EndRunsWithoutMattersOptions,
): Promise<{ runIds: string[]; holders: RunHolder[] }> => {
  const ofOwner = and(
    eq(runs.userId, owner.userId),
    eq(runs.organizationId, owner.organizationId),
  );
  const open = await tx
    .select({ runId: runs.runId })
    .from(runs)
    .where(
      and(
        ofOwner,
        inArray(runs.state, DESKTOP_RUNNER_OPEN_RUN_STATES),
        not(runReachesItsMattersSql()),
      ),
    );
  const runIds = await loseRuns(tx, {
    ids: open.map(({ runId }) => runId),
    of: ofOwner,
    lostReason: "access_removed",
    now,
  });
  return { runIds, holders: await connectedHoldersOf(tx, runIds) };
};

type BoundRunsOptions = {
  binding: RunnerBinding;
  runIds: readonly string[];
};

/** Those of a socket's runs the API ended as lost. */
export const readLostRuns = async (
  db: Pick<DesktopRunnerDb, "select">,
  { binding, runIds }: BoundRunsOptions,
): Promise<string[]> =>
  (
    await db
      .select({ runId: runs.runId })
      .from(runs)
      .where(
        and(
          inArray(runs.runId, [...runIds]),
          boundTo(binding),
          eq(runs.state, "lost"),
        ),
      )
  ).map(({ runId }) => runId);

/**
 * Those of a socket's runs that may be given a token now: each is open, and
 * its member reaches every matter it holds.
 */
export const readRunsAllowedToken = async (
  db: Pick<DesktopRunnerDb, "select">,
  { binding, runIds }: BoundRunsOptions,
): Promise<ReadonlySet<string>> =>
  new Set(
    (
      await db
        .select({ runId: runs.runId })
        .from(runs)
        .where(
          and(
            inArray(runs.runId, [...runIds]),
            boundTo(binding),
            inArray(runs.state, DESKTOP_RUNNER_OPEN_RUN_STATES),
            runReachesItsMattersSql(),
          ),
        )
    ).map(({ runId }) => runId),
  );

/**
 * Whether the runner row still names this socket: it lost its connection
 * without a newer socket taking the computer over.
 */
export const isLatestRunnerSession = async (
  db: Pick<DesktopRunnerDb, "select">,
  { binding, sessionId }: SessionOptions,
): Promise<boolean> =>
  (
    await db
      .select({ sessionId: runner.sessionId })
      .from(runner)
      .where(
        and(
          runnerKey(binding),
          eq(runner.sessionId, sessionId),
          // A retired key never claims its computer again.
          ne(runner.connection, "retired"),
        ),
      )
      .limit(1)
  ).length > 0;

/** Record that a socket closed, unless a newer one already took over. */
export const releaseRunnerSession = async (
  db: DesktopRunnerDb,
  { binding, sessionId }: SessionOptions,
) => {
  // audit: skip - runner socket bookkeeping; the run's caller audits the work
  await db
    .update(runner)
    .set({ connection: "disconnected" })
    .where(
      and(
        runnerKey(binding),
        eq(runner.sessionId, sessionId),
        // A retired key stays retired when its socket closes.
        eq(runner.connection, "connected"),
      ),
    );
};

type RenewOptions = SessionOptions & { now: Date; leaseMs: number };

type RenewResult =
  /** Another socket of the same installation and key is current. */
  | { type: "superseded" }
  /**
   * The runs this socket holds that are still open, and those of them that are
   * running, read with the renewal. A run started but not yet accepted is open
   * and not running.
   */
  | {
      type: "current";
      open: ReadonlySet<string>;
      running: ReadonlySet<string>;
    };

/**
 * A heartbeat of the current socket: the runner is seen, and every open run it
 * holds keeps its lease. A run whose lease lapsed while the socket stayed open
 * returns to the state it had. Returns `false` when this socket is no longer
 * the desktop's current one.
 */
export const renewRunnerSession = async (
  db: DesktopRunnerDb,
  { binding, sessionId, now, leaseMs }: RenewOptions,
): Promise<RenewResult> =>
  await withAggregateTransaction(db, async (tx) => {
    // audit: skip - runner socket bookkeeping; the run's caller audits the work
    // A runner retired by a newer device key of its installation is no
    // longer current, whichever socket holds it.
    const seen = await tx
      .update(runner)
      .set({ lastSeenAt: now })
      .where(
        and(
          runnerKey(binding),
          eq(runner.sessionId, sessionId),
          eq(runner.connection, "connected"),
        ),
      )
      .returning({ sessionId: runner.sessionId });
    if (seen.length === 0) {
      return { type: "superseded" };
    }
    const lapsed = (
      await tx
        .select({ runId: runs.runId })
        .from(runs)
        .where(and(boundTo(binding), eq(runs.state, "waiting_for_computer")))
    ).map(({ runId }) => runId);
    const lease = leaseUntil(now, leaseMs);
    await transitionLifecycleBatch({
      tx,
      spec: DESKTOP_RUNNER_RUN_TRANSITIONS,
      ids: lapsed,
      moves: { state: { from: ["waiting_for_computer"], to: "assigned" } },
      guard: guarded(boundTo(binding), isNull(runs.acceptedAt)),
      set: { leaseExpiresAt: lease, updatedAt: now },
      recordTransitionAuditEvent: skipRunAudit,
    });
    await transitionLifecycleBatch({
      tx,
      spec: DESKTOP_RUNNER_RUN_TRANSITIONS,
      ids: lapsed,
      moves: { state: { from: ["waiting_for_computer"], to: "running" } },
      guard: guarded(boundTo(binding), isNotNull(runs.acceptedAt)),
      set: { leaseExpiresAt: lease, updatedAt: now },
      recordTransitionAuditEvent: skipRunAudit,
    });
    await tx
      .update(runs)
      .set({ leaseExpiresAt: lease, updatedAt: now })
      .where(
        and(
          boundTo(binding),
          inArray(runs.state, DESKTOP_RUNNER_LEASED_RUN_STATES),
        ),
      );
    const open = await tx
      .select({ runId: runs.runId, state: runs.state })
      .from(runs)
      .where(
        and(
          boundTo(binding),
          inArray(runs.state, DESKTOP_RUNNER_OPEN_RUN_STATES),
        ),
      );
    return {
      type: "current",
      open: new Set(open.map(({ runId }) => runId)),
      running: new Set(
        open
          .filter(({ state }) => state === "running")
          .map(({ runId }) => runId),
      ),
    };
  });

/** One report the computer makes about itself over its socket. */
type ComputerReport =
  | Pick<typeof runner.$inferInsert, "harnesses">
  | (Pick<typeof runner.$inferInsert, "linkedFolders"> & {
      approvedFolderIds: SQL;
    })
  | (Pick<typeof runner.$inferInsert, "backgroundTasks"> & {
      backgroundStops: SQL;
    });

/**
 * Store a report of the computer on its runner row while this socket holds
 * it; `false` when the socket is not current.
 */
const writeComputerReport = async (
  tx: Transaction,
  { binding, sessionId }: SessionOptions,
  report: ComputerReport,
): Promise<boolean> => {
  // audit: skip - runner socket bookkeeping; the row stores the computer's own harness, linked folder and background work reports
  const updated = await tx
    .update(runner)
    .set(report)
    .where(and(runnerKey(binding), eq(runner.sessionId, sessionId)))
    .returning({ desktopId: runner.desktopId });
  return updated.length > 0;
};

type HarnessStatusOptions = SessionOptions & {
  report: DesktopRunnerHarnessReport;
};

/** Replace one harness's report; returns `false` when the socket is not current. */
export const recordHarnessStatus = async (
  db: DesktopRunnerDb,
  { binding, sessionId, report }: HarnessStatusOptions,
): Promise<boolean> =>
  await withAggregateTransaction(db, async (tx) => {
    const [row] = await tx
      .select({ harnesses: runner.harnesses })
      .from(runner)
      .where(and(runnerKey(binding), eq(runner.sessionId, sessionId)))
      .limit(1);
    if (row === undefined) {
      return false;
    }
    const harnesses = [
      ...storedHarnessReports(row.harnesses).filter(
        ({ id }) => id !== report.id,
      ),
      report,
    ];
    return await writeComputerReport(tx, { binding, sessionId }, { harnesses });
  });

type LinkedFoldersOptions = SessionOptions & {
  folders: readonly DesktopRunnerLinkedFolder[];
};

/**
 * Replace the computer's linked folders, dropping approvals of folders it no
 * longer reports; returns `false` when the socket is not current.
 */
export const recordLinkedFolders = async (
  db: DesktopRunnerDb,
  { binding, sessionId, folders }: LinkedFoldersOptions,
): Promise<boolean> =>
  await withAggregateTransaction(
    db,
    async (tx) =>
      await writeComputerReport(
        tx,
        { binding, sessionId },
        {
          linkedFolders: [...folders],
          approvedFolderIds: keptFolderApprovals(folders),
        },
      ),
  );

type ApproveLinkedFolderOptions = {
  owner: RunOwner;
  desktopId: string;
  linkId: string;
  /** Records the approval's audit event, in the approval's transaction. */
  recordAuditEvent: AuditRecorder;
};

/**
 * Record the member's OK for runs to work in a folder linked on one of their
 * computers, on every device key of that installation that reports it, with
 * its audit event in the same transaction: an approval whose audit event
 * cannot be written is not kept. `false` when none of them reports the
 * folder; nothing is then recorded.
 */
export const approveLinkedFolder = async (
  db: DesktopRunnerDb,
  { owner, desktopId, linkId, recordAuditEvent }: ApproveLinkedFolderOptions,
): Promise<boolean> =>
  await withAggregateTransaction(db, async (tx) => {
    const updated = await tx
      .update(runner)
      .set({
        approvedFolderIds: sql`CASE WHEN ${linkId}::uuid = ANY(${runner.approvedFolderIds}) THEN ${runner.approvedFolderIds} ELSE array_append(${runner.approvedFolderIds}, ${linkId}::uuid) END`,
      })
      .where(
        and(
          eq(runner.userId, owner.userId),
          eq(runner.organizationId, owner.organizationId),
          eq(runner.desktopId, desktopId),
          ne(runner.connection, "retired"),
          sql`${runner.linkedFolders} @> ${JSON.stringify([{ id: linkId }])}::text::jsonb`,
        ),
      )
      .returning({ desktopId: runner.desktopId });
    if (updated.length === 0) {
      return false;
    }
    await recordAuditEvent(tx, {
      action: AUDIT_ACTION.CREATE,
      resourceType: AUDIT_RESOURCE_TYPE.CHAT_LOCAL_FOLDER_APPROVAL,
      resourceId: linkId,
      workspaceId: null,
      metadata: { desktopId },
    });
    return true;
  });

type BackgroundTasksOptions = SessionOptions & {
  runId: string;
  count: number;
};

/**
 * Store what a run's computer reports running in the background for the
 * run's chat, on the runner row of the socket that reports it: a claim of a
 * newer socket replaces that row's counts, so a replaced socket never writes
 * after it. `not_current` when the socket was replaced, `unknown_run` for a
 * run that is not this computer's; either changes nothing. `too_many` when
 * the socket would hold counts of more runs than it may hold.
 */
export const recordBackgroundTasks = async (
  db: DesktopRunnerDb,
  { binding, sessionId, runId, count }: BackgroundTasksOptions,
): Promise<"applied" | "not_current" | "unknown_run" | "too_many"> =>
  await withAggregateTransaction(db, async (tx) => {
    const [row] = await tx
      .select({ backgroundTasks: runner.backgroundTasks })
      .from(runner)
      .where(and(runnerKey(binding), eq(runner.sessionId, sessionId)))
      .limit(1);
    if (row === undefined) {
      return "not_current";
    }
    const [run] = await tx
      .select({ runId: runs.runId })
      .from(runs)
      .where(and(boundTo(binding), eq(runs.runId, runId)))
      .limit(1);
    if (run === undefined) {
      return "unknown_run";
    }
    // Keyed by the stored id, the form the read joins on.
    const others = Object.entries(
      storedBackgroundTasks(row.backgroundTasks),
    ).filter(([id]) => id !== run.runId);
    const backgroundTasks = Object.fromEntries(
      count === 0 ? others : [...others, [run.runId, count]],
    );
    if (Object.keys(backgroundTasks).length > MAX_BACKGROUND_RUNS) {
      return "too_many";
    }
    return (await writeComputerReport(
      tx,
      { binding, sessionId },
      {
        backgroundTasks,
        // At 0 the work ended, or the chat's next run took it: nothing is
        // left to stop.
        backgroundStops:
          count === 0
            ? sql`${runner.backgroundStops} - ${run.runId}::text`
            : sql`${runner.backgroundStops}`,
      },
    ))
      ? "applied"
      : "not_current";
  });

type LateSessionLossOptions = SessionOptions & {
  runId: string;
  reason: DesktopRunnerSessionLossReason;
};

/**
 * A finished run's session is lost after all: the harness process its
 * completed turn kept for background work said, as it exited after the
 * run's finish, that it could not save the session. The run then names no
 * session or boundary, as a finish that said so would leave it, so the
 * chat's next turn on the computer starts from its messages. Applying it
 * again changes nothing. `not_current` when the socket was replaced,
 * `unknown_run` for a run that is not this computer's or ended without a
 * finish (it names no session to lose), `not_finished` while the run's
 * finish has not arrived: the desktop sends the report again after its next
 * `welcome`.
 */
export const recordLateSessionLoss = async (
  db: DesktopRunnerDb,
  { binding, sessionId, runId, reason }: LateSessionLossOptions,
): Promise<"applied" | "not_current" | "unknown_run" | "not_finished"> =>
  await withAggregateTransaction(db, async (tx) => {
    const [row] = await tx
      .select({ sessionId: runner.sessionId })
      .from(runner)
      .where(and(runnerKey(binding), eq(runner.sessionId, sessionId)))
      .limit(1);
    if (row === undefined) {
      return "not_current";
    }
    const [run] = await tx
      .select({ state: runs.state })
      .from(runs)
      .where(and(boundTo(binding), eq(runs.runId, runId)))
      .limit(1);
    if (run === undefined) {
      return "unknown_run";
    }
    switch (run.state) {
      case "finished":
        break;
      case "assigned":
      case "running":
      case "waiting_for_computer":
        return "not_finished";
      case "rejected":
      case "lost":
        return "unknown_run";
      default:
        run.state satisfies never;
        return panic("Unhandled desktop runner run state");
    }
    // audit: skip - runner socket bookkeeping; the run's caller audits the work
    await tx
      .update(runs)
      .set({
        harnessSessionId: null,
        harnessBoundary: null,
        harnessSessionLost: reason,
      })
      .where(
        and(
          boundTo(binding),
          eq(runs.runId, runId),
          isNull(runs.harnessSessionLost),
        ),
      );
    return "applied";
  });

type RunTransitionOptions = {
  binding: RunnerBinding;
  runId: string;
  now: Date;
  leaseMs: number;
};

/** What a run message did to its run, from the socket's point of view. */
export type RunTransition =
  | { type: "applied" }
  | { type: "unknown_run" }
  | { type: "invalid_state"; state: DesktopRunnerRunState };

const readBoundRun = async (
  tx: Transaction,
  binding: RunnerBinding,
  runId: string,
) =>
  (
    await tx
      .select({
        state: runs.state,
        ackSeq: runs.ackSeq,
        acceptedAt: runs.acceptedAt,
      })
      .from(runs)
      .where(and(boundTo(binding), eq(runs.runId, runId)))
      .limit(1)
  ).at(0);

/** The desktop started the run; repeating it changes nothing. */
export const recordRunAccepted = async (
  db: DesktopRunnerDb,
  { binding, runId, now, leaseMs }: RunTransitionOptions,
): Promise<RunTransition> =>
  await withAggregateTransaction(db, async (tx) => {
    // audit: skip - runner socket bookkeeping; the run's caller audits the work
    const accepted = await transitionLifecycle({
      tx,
      spec: DESKTOP_RUNNER_RUN_TRANSITIONS,
      id: runId,
      moves: { state: { from: DESKTOP_RUNNER_OPEN_RUN_STATES, to: "running" } },
      guard: guarded(boundTo(binding)),
      set: {
        acceptedAt: acceptedNow(now),
        leaseExpiresAt: leaseUntil(now, leaseMs),
        updatedAt: now,
      },
      recordTransitionAuditEvent: skipRunAudit,
    });
    if (accepted.type === "transitioned") {
      // The run's request reached the harness: any restore note it carried
      // is told now, and no later run repeats it.
      await markFolderRestoreNotesTold(tx, { runId, now });
      return { type: "applied" };
    }
    const run = await readBoundRun(tx, binding, runId);
    return run === undefined
      ? { type: "unknown_run" }
      : { type: "invalid_state", state: run.state };
  });

type RunRejectedOptions = Omit<RunTransitionOptions, "leaseMs"> & {
  reason: Extract<
    DesktopRunnerDesktopMessage,
    { type: typeof DESKTOP_RUNNER_DESKTOP_MESSAGE.runRejected }
  >["reason"];
};

/** The desktop refused a run it never accepted; repeating it changes nothing. */
export const recordRunRejected = async (
  db: DesktopRunnerDb,
  { binding, runId, reason, now }: RunRejectedOptions,
): Promise<RunTransition> =>
  await withAggregateTransaction(db, async (tx) => {
    // audit: skip - runner socket bookkeeping; the run's caller audits the work
    const rejected = await transitionLifecycle({
      tx,
      spec: DESKTOP_RUNNER_RUN_TRANSITIONS,
      id: runId,
      moves: {
        state: { from: ["assigned", "waiting_for_computer"], to: "rejected" },
      },
      guard: guarded(boundTo(binding), isNull(runs.acceptedAt)),
      set: { rejectReason: reason, updatedAt: now },
      recordTransitionAuditEvent: skipRunAudit,
    });
    if (rejected.type === "transitioned") {
      return { type: "applied" };
    }
    const run = await readBoundRun(tx, binding, runId);
    if (run === undefined) {
      return { type: "unknown_run" };
    }
    return run.state === "rejected"
      ? { type: "applied" }
      : { type: "invalid_state", state: run.state };
  });

/** What persisting one sequenced run message did. */
export type PersistedRunMessage =
  | { type: "persisted"; seq: number }
  | { type: "duplicate"; ackSeq: number }
  | { type: "gap"; ackSeq: number }
  | { type: "unknown_run" }
  | { type: "invalid_state"; state: DesktopRunnerRunState }
  /** The message would take the run past what it may store; the run is lost. */
  | { type: "run_limit" };

type RunStorageLimits = Pick<
  DesktopRunnerLimits,
  "maxMessagesPerRun" | "maxMessageBytesPerRun"
>;

/** Run states that accept the next sequenced message. */
const SEQUENCED_RUN_STATES = [
  "running",
  "waiting_for_computer",
] as const satisfies readonly DesktopRunnerRunState[];

type AdvanceOptions = {
  tx: Transaction;
  binding: RunnerBinding;
  message: MaskedRunMessage;
  /** UTF-8 bytes of the message as stored. */
  bytes: number;
  now: Date;
  leaseMs: number;
  limits: RunStorageLimits;
};

/**
 * The session a finished run leaves. A lost session is dropped, whatever
 * else the finish names, so no later turn resumes or forks it. A run that
 * ends without naming its session keeps the one it reported opening. A
 * boundary is a point in the session the finish names; the contract lets
 * only a completed run send one.
 */
const finishedSession = (
  message: Extract<
    SequencedRunMessage,
    { type: typeof DESKTOP_RUNNER_DESKTOP_MESSAGE.runFinished }
  >,
) => {
  if (message.harnessSessionLost !== null) {
    return {
      harnessSessionId: null,
      harnessBoundary: null,
      harnessSessionLost: message.harnessSessionLost,
    };
  }
  return {
    harnessSessionId: message.harnessSessionId ?? sql`${runs.harnessSessionId}`,
    harnessBoundary:
      message.harnessSessionId === null ? null : message.harnessBoundary,
    harnessSessionLost: null,
  };
};

/**
 * Advance a run's acknowledged position by one. A message proves the desktop
 * accepted the run; `run.finished` ends it, anything else keeps it running.
 */
const advanceRun = async ({
  tx,
  binding,
  message,
  bytes,
  now,
  leaseMs,
  limits,
}: AdvanceOptions) => {
  const guard = guarded(
    boundTo(binding),
    eq(runs.ackSeq, message.seq - 1),
    sql`${runs.messageBytes} + ${bytes} <= ${limits.maxMessageBytesPerRun}`,
  );
  const advanced = {
    ackSeq: message.seq,
    messageBytes: sql`${runs.messageBytes} + ${bytes}`,
    acceptedAt: acceptedNow(now),
    leaseExpiresAt: leaseUntil(now, leaseMs),
    updatedAt: now,
  };
  switch (message.type) {
    case DESKTOP_RUNNER_DESKTOP_MESSAGE.runFinished:
      return await transitionLifecycle({
        tx,
        spec: DESKTOP_RUNNER_RUN_TRANSITIONS,
        id: message.runId,
        moves: { state: { from: SEQUENCED_RUN_STATES, to: "finished" } },
        guard,
        set: {
          ...advanced,
          outcome: message.outcome,
          ...finishedSession(message),
        },
        recordTransitionAuditEvent: skipRunAudit,
      });
    case DESKTOP_RUNNER_DESKTOP_MESSAGE.runEvent: {
      // The session is recorded as soon as it takes the run's prompt: a run
      // lost or failed after that may have changed the session, so the
      // session lookup must see it even without a `run.finished`.
      const opened = openedSessionOf(message.chunk);
      return await transitionLifecycle({
        tx,
        spec: DESKTOP_RUNNER_RUN_TRANSITIONS,
        id: message.runId,
        moves: { state: { from: SEQUENCED_RUN_STATES, to: "running" } },
        guard,
        set:
          opened === null
            ? advanced
            : {
                ...advanced,
                // Only a session of the run's own harness counts.
                harnessSessionId: sql`case when ${runs.harness} = ${opened.harness} then ${opened.sessionId} else ${runs.harnessSessionId} end`,
              },
        recordTransitionAuditEvent: skipRunAudit,
      });
    }
    case DESKTOP_RUNNER_DESKTOP_MESSAGE.runApprovalRequest:
      return await transitionLifecycle({
        tx,
        spec: DESKTOP_RUNNER_RUN_TRANSITIONS,
        id: message.runId,
        moves: { state: { from: SEQUENCED_RUN_STATES, to: "running" } },
        guard,
        set: advanced,
        recordTransitionAuditEvent: skipRunAudit,
      });
    default: {
      message satisfies never;
      return panic("Unknown sequenced desktop runner message");
    }
  }
};

/**
 * The request a stored message asks the member to answer: an approval
 * request, or an event whose chunk pauses the run for a blocking question.
 * An answer is matched to the run by it.
 */
const requestIdOf = (message: SequencedRunMessage): string | null => {
  switch (message.type) {
    case DESKTOP_RUNNER_DESKTOP_MESSAGE.runApprovalRequest:
      return message.requestId;
    case DESKTOP_RUNNER_DESKTOP_MESSAGE.runEvent: {
      const pause = questionPauseOf(message.chunk);
      // The socket refuses a malformed pause before it is stored.
      return pause.type === "question" ? pause.requestId : null;
    }
    case DESKTOP_RUNNER_DESKTOP_MESSAGE.runFinished:
      return null;
    default: {
      message satisfies never;
      return panic("Unknown sequenced desktop runner message");
    }
  }
};

type PersistRunMessageOptions = {
  binding: RunnerBinding;
  /** Masked: what a run produced is stored without the credentials in it. */
  message: MaskedRunMessage;
  /** What the message asks the member to approve (`askedHashesOf`). */
  askedHashes?: AskedHashes | null;
  now: Date;
  leaseMs: number;
  limits: RunStorageLimits;
};

/**
 * Store the next message of a run and advance its acknowledged position in
 * one transaction. Positions advance one at a time, so the stored log never
 * has a hole; a position already stored is a duplicate and changes nothing.
 */
export const persistRunMessage = async (
  db: DesktopRunnerDb,
  {
    binding,
    message,
    askedHashes = null,
    now,
    leaseMs,
    limits,
  }: PersistRunMessageOptions,
): Promise<PersistedRunMessage> =>
  await withAggregateTransaction(db, async (tx) => {
    const stored: StoredRunMessage =
      askedHashes === null ? message : { ...message, askedHashes };
    const bytes = Buffer.byteLength(JSON.stringify(stored));
    // audit: skip - runner socket bookkeeping; the run's caller audits the work
    const advanced =
      message.seq > limits.maxMessagesPerRun
        ? ({ type: "stale" } as const)
        : await advanceRun({
            tx,
            binding,
            message,
            bytes,
            now,
            leaseMs,
            limits,
          });
    if (advanced.type === "transitioned") {
      await tx.insert(desktopRunnerEvents).values({
        runId: message.runId,
        seq: message.seq,
        type: message.type,
        requestId: requestIdOf(message),
        message: stored,
      });
      // A run's word on which steps it still has to send is recorded with
      // the event that carries it: both are stored, or neither is and the
      // computer sends the event again.
      const awaited =
        message.type === DESKTOP_RUNNER_DESKTOP_MESSAGE.runEvent
          ? announcedAwaitedSteps(message.chunk)
          : null;
      if (awaited !== null) {
        await recordAwaitedSteps(tx, {
          owner: binding,
          runId: message.runId,
          stepKeys: awaited,
        });
      }
      return { type: "persisted", seq: message.seq };
    }
    const run = await readBoundRun(tx, binding, message.runId);
    if (run === undefined) {
      return { type: "unknown_run" };
    }
    if (message.seq <= run.ackSeq) {
      return { type: "duplicate", ackSeq: run.ackSeq };
    }
    if (message.seq > run.ackSeq + 1) {
      return { type: "gap", ackSeq: run.ackSeq };
    }
    if (!SEQUENCED_RUN_STATES.some((state) => state === run.state)) {
      return { type: "invalid_state", state: run.state };
    }
    // The next position of an open run failed only on what the run may store.
    const ended = await transitionLifecycle({
      tx,
      spec: DESKTOP_RUNNER_RUN_TRANSITIONS,
      id: message.runId,
      moves: { state: { from: SEQUENCED_RUN_STATES, to: "lost" } },
      guard: guarded(boundTo(binding)),
      set: { updatedAt: now },
      recordTransitionAuditEvent: skipRunAudit,
    });
    return ended.type === "transitioned"
      ? { type: "run_limit" }
      : { type: "invalid_state", state: run.state };
  });

/** Run states after which nothing more happens to a run. */
const ENDED_RUN_STATES = [
  "finished",
  "rejected",
  "lost",
] as const satisfies readonly DesktopRunnerRunState[];

type PruneEndedRunsOptions = {
  now: Date;
  retentionMs: number;
  /** The shorter window of a completion run, which holds the messages it was given. */
  completionRetentionMs: number;
  limit: number;
};

/**
 * Delete runs that ended more than their retention window ago; their commands
 * and messages go with them by cascade.
 */
export const pruneEndedRuns = async (
  db: DesktopRunnerDb,
  { now, retentionMs, completionRetentionMs, limit }: PruneEndedRunsOptions,
): Promise<string[]> => {
  const cutoff = new Date(now.getTime() - retentionMs);
  const completionCutoff = new Date(now.getTime() - completionRetentionMs);
  const pastRetention = or(
    sql`${runs.updatedAt} <= ${cutoff}::timestamptz`,
    and(
      eq(runs.kind, "completion"),
      sql`${runs.updatedAt} <= ${completionCutoff}::timestamptz`,
    ),
  );
  return await withSkipLockedBatch({
    database: db,
    limit,
    select: (tx) =>
      tx
        .select({ runId: runs.runId })
        .from(runs)
        .where(and(inArray(runs.state, ENDED_RUN_STATES), pastRetention))
        .orderBy(asc(runs.updatedAt))
        .limit(limit)
        .$dynamic(),
    run: async (tx, rows) => {
      if (rows.length === 0) {
        return [];
      }
      // audit: skip - retention of runner bookkeeping past its window
      const deleted = await tx
        .delete(runs)
        .where(
          and(
            inArray(
              runs.runId,
              rows.map(({ runId }) => runId),
            ),
            inArray(runs.state, ENDED_RUN_STATES),
          ),
        )
        .returning({ runId: runs.runId });
      return deleted.map(({ runId }) => runId);
    },
  });
};

type ExpireLeasesOptions = { now: Date; limit: number };

/**
 * Move runs whose lease lapsed to `waiting_for_computer`. They stay bound to
 * their desktop; rows another task is expiring are skipped, not waited on.
 */
export const expireRunLeases = async (
  db: DesktopRunnerDb,
  { now, limit }: ExpireLeasesOptions,
): Promise<string[]> =>
  await withSkipLockedBatch({
    database: db,
    limit,
    select: (tx) =>
      tx
        .select({ runId: runs.runId })
        .from(runs)
        .where(
          and(
            inArray(runs.state, DESKTOP_RUNNER_LEASED_RUN_STATES),
            sql`${runs.leaseExpiresAt} <= ${now}::timestamptz`,
          ),
        )
        .orderBy(asc(runs.leaseExpiresAt))
        .limit(limit)
        .$dynamic(),
    run: async (tx, rows) => {
      if (rows.length === 0) {
        return [];
      }
      // audit: skip - runner socket bookkeeping; the run's caller audits the work
      return await transitionLifecycleBatch({
        tx,
        spec: DESKTOP_RUNNER_RUN_TRANSITIONS,
        ids: rows.map(({ runId }) => runId),
        moves: {
          state: {
            from: DESKTOP_RUNNER_LEASED_RUN_STATES,
            to: "waiting_for_computer",
          },
        },
        set: { updatedAt: now },
        recordTransitionAuditEvent: skipRunAudit,
      });
    },
  });

type ExpireAbandonedOptions = {
  now: Date;
  abandonedMs: number;
  unacceptedMs: number;
  /** How long a completion run may wait to be accepted, written or not. */
  completionAcceptMs: number;
  /** How long a completion run may stay open at all. */
  completionRunMs: number;
  limit: number;
};

/**
 * End runs never written to a socket within the unaccepted window, and the
 * others whose computer has not taken or come back to them within the
 * abandon window, as `lost`. A run is never handed to another computer, so
 * this is how the API ends one its desktop no longer serves. A run never
 * written is counted from its creation: a heartbeat renews its lease, and
 * however its delivery failed (a lost ring, a key the computer no longer
 * connects with), the turn learns in bounded time that its computer did not
 * pick it up. A run that was written keeps the longer window, since the
 * desktop starts a run before its acceptance reaches the API. A completion
 * run has a caller waiting on it, which answers from the cloud instead after
 * a short while: it ends once it was not accepted within seconds, or once its
 * computer is away past the time a completion may take at all.
 */
export const expireAbandonedRuns = async (
  db: DesktopRunnerDb,
  {
    now,
    abandonedMs,
    unacceptedMs,
    completionAcceptMs,
    completionRunMs,
    limit,
  }: ExpireAbandonedOptions,
): Promise<string[]> => {
  const abandonedBefore = new Date(now.getTime() - abandonedMs);
  const unacceptedBefore = new Date(now.getTime() - unacceptedMs);
  const completionAcceptBefore = new Date(now.getTime() - completionAcceptMs);
  const completionRunBefore = new Date(now.getTime() - completionRunMs);
  const ended = () =>
    or(
      and(
        eq(runs.kind, "completion"),
        inArray(runs.state, ["assigned", "waiting_for_computer"]),
        or(
          and(
            isNull(runs.acceptedAt),
            sql`${runs.createdAt} <= ${completionAcceptBefore}::timestamptz`,
          ),
          sql`${runs.createdAt} <= ${completionRunBefore}::timestamptz`,
        ),
      ),
      // Never written to a socket: no computer can be running it.
      and(
        inArray(runs.state, ["assigned", "waiting_for_computer"]),
        isNull(runs.deliveredAt),
        sql`${runs.createdAt} <= ${unacceptedBefore}::timestamptz`,
      ),
      // Written to a socket but never accepted: its computer may be running
      // it and lost the connection before the acceptance arrived.
      and(
        eq(runs.state, "assigned"),
        sql`${runs.createdAt} <= ${abandonedBefore}::timestamptz`,
      ),
      and(
        eq(runs.state, "waiting_for_computer"),
        sql`${runs.updatedAt} <= ${abandonedBefore}::timestamptz`,
      ),
    );
  return await withSkipLockedBatch({
    database: db,
    limit,
    select: (tx) =>
      tx
        .select({ runId: runs.runId })
        .from(runs)
        .where(ended())
        .orderBy(asc(runs.updatedAt))
        .limit(limit)
        .$dynamic(),
    run: async (tx, rows) => {
      if (rows.length === 0) {
        return [];
      }
      // audit: skip - runner socket bookkeeping; the run's caller audits the work
      return await transitionLifecycleBatch({
        tx,
        spec: DESKTOP_RUNNER_RUN_TRANSITIONS,
        ids: rows.map(({ runId }) => runId),
        moves: {
          state: { from: ["assigned", "waiting_for_computer"], to: "lost" },
        },
        guard: guarded(ended()),
        set: { updatedAt: now },
        recordTransitionAuditEvent: skipRunAudit,
      });
    },
  });
};

/** Where to ring for the runs whose computer is connected. */
const connectedHoldersOf = async (
  db: Pick<DesktopRunnerDb, "select">,
  runIds: readonly string[],
): Promise<RunHolder[]> => {
  if (runIds.length === 0) {
    return [];
  }
  return await db
    .select({ sessionId: runner.sessionId, instanceId: runner.instanceId })
    .from(runs)
    .innerJoin(
      runner,
      and(
        eq(runner.userId, runs.userId),
        eq(runner.organizationId, runs.organizationId),
        eq(runner.desktopId, runs.desktopId),
        eq(runner.deviceJkt, runs.deviceJkt),
        eq(runner.connection, "connected"),
      ),
    )
    .where(inArray(runs.runId, [...runIds]));
};

/**
 * Queue a cancel for every open run no one reads any longer: a chat run whose
 * turn no longer holds it (`CHAT_TURN_RUN_ENDING_STATUSES`), as the turn was
 * stopped, failed, superseded or ended while its run still waited or worked,
 * or the turn is gone (a truncation deleted it, or the run predates turn
 * references); and a completion run open longer than a completion may take,
 * whose caller answered from the cloud. A turn may end on any API task, or
 * with no task alive, so the sweep finds these from the rows rather than from
 * whoever ended the turn. One statement queues them all; a run keeps one
 * cancel (its key is the run), so a later sweep queues nothing more. Returns
 * where to ring for the cancels whose computer is connected.
 */
export const cancelRunsNoOneReads = async (
  db: Pick<DesktopRunnerDb, "select" | "insert">,
  {
    now,
    completionRunMs,
    limit,
  }: { now: Date; completionRunMs: number; limit: number },
): Promise<RunHolder[]> => {
  const overdueBefore = new Date(now.getTime() - completionRunMs);
  const unread = db
    .select({
      runId: runs.runId,
      kind: sql<"run.cancel">`'run.cancel'`.as("kind"),
      commandKey: sql<string>`${runs.runId}`.as("command_key"),
      payload:
        sql<object>`jsonb_build_object('type', 'run.cancel', 'runId', ${runs.runId}::text)`.as(
          "payload",
        ),
    })
    .from(runs)
    .leftJoin(chatTurns, eq(chatTurns.id, runs.chatTurnId))
    .where(
      and(
        inArray(runs.state, DESKTOP_RUNNER_OPEN_RUN_STATES),
        or(
          and(
            eq(runs.kind, "chat"),
            isNotNull(runs.chatThreadId),
            or(
              isNull(runs.chatTurnId),
              lifecycleIn(chatTurns.status, CHAT_TURN_RUN_ENDING_STATUSES),
            ),
          ),
          and(
            eq(runs.kind, "completion"),
            sql`${runs.createdAt} <= ${overdueBefore}::timestamptz`,
          ),
        ),
        // A run with its cancel queued is not read again.
        sql`NOT EXISTS (SELECT 1 FROM ${desktopRunnerCommands} WHERE ${desktopRunnerCommands.runId} = ${runs.runId} AND ${desktopRunnerCommands.kind} = 'run.cancel')`,
      ),
    )
    .orderBy(asc(runs.updatedAt))
    .limit(limit);
  // audit: skip - runner socket bookkeeping; the chat turn or completion caller audits the work
  const queued = await db
    .insert(desktopRunnerCommands)
    .select(unread)
    .onConflictDoNothing()
    .returning({ runId: desktopRunnerCommands.runId });
  return await connectedHoldersOf(
    db,
    queued.map(({ runId }) => runId),
  );
};

/** Completions one member may have open on their computers at once. */
export const MAX_OPEN_COMPLETIONS_PER_MEMBER = 3;
/**
 * Higher open-completion ceiling for interactive multi-model consults so up to
 * 4 parallel local consult workers can run even when routine background
 * completions are already open.
 */
export const MAX_OPEN_CONSULT_COMPLETIONS_PER_MEMBER =
  MAX_OPEN_COMPLETIONS_PER_MEMBER + 4;

/** How many completion runs of `owner` are still open, on any computer. */
export const countOpenCompletionRuns = async (
  db: Pick<DesktopRunnerDb, "select">,
  owner: RunOwner,
): Promise<number> => {
  const [row] = await db
    .select({ open: sql<number>`count(*)::int` })
    .from(runs)
    .where(
      and(
        eq(runs.userId, owner.userId),
        eq(runs.organizationId, owner.organizationId),
        eq(runs.kind, "completion"),
        inArray(runs.state, DESKTOP_RUNNER_OPEN_RUN_STATES),
      ),
    );
  return row?.open ?? 0;
};

export type PendingCommand = {
  readonly id: number;
  readonly runId: string;
  readonly kind: DesktopRunnerCommandKind;
  readonly payload: unknown;
  readonly tokenKind: AgentRunKind;
  readonly workspaceIds: readonly SafeId<"workspace">[];
};

type PendingCommandsOptions = SessionOptions & {
  afterId: number;
  limit: number;
  now: Date;
};

type PendingCommandsResult =
  | {
      type: "current";
      commands: PendingCommand[];
      /** When each stop of a run's background work was asked, by run id. */
      backgroundStops: Record<string, string>;
    }
  | { type: "superseded" };

/**
 * Commands queued after `afterId` for the open runs bound to this socket, in
 * queue order, and the background stops its computer can still answer in
 * time. A socket that is no longer the desktop's current one, or whose
 * key a relink retired, gets none: the commands are read in the same
 * statement that matches this socket's connected session on the runner row,
 * so a takeover committed at any point leaves the superseded socket without
 * them.
 */
export const readPendingCommands = async (
  db: DesktopRunnerDb,
  { binding, sessionId, afterId, limit, now }: PendingCommandsOptions,
): Promise<PendingCommandsResult> => {
  const current = and(
    runnerKey(binding),
    eq(runner.sessionId, sessionId),
    eq(runner.connection, "connected"),
  );
  const rows = await db
    .select({
      id: desktopRunnerCommands.id,
      runId: desktopRunnerCommands.runId,
      kind: desktopRunnerCommands.kind,
      payload: desktopRunnerCommands.payload,
      chatThreadId: runs.chatThreadId,
      workspaceIds: runs.workspaceIds,
      backgroundStops: runner.backgroundStops,
    })
    .from(desktopRunnerCommands)
    .innerJoin(runs, eq(runs.runId, desktopRunnerCommands.runId))
    .innerJoin(runner, current)
    .where(
      and(
        boundTo(binding),
        inArray(runs.state, DESKTOP_RUNNER_OPEN_RUN_STATES),
        gt(desktopRunnerCommands.id, afterId),
      ),
    )
    .orderBy(asc(desktopRunnerCommands.id))
    .limit(limit);
  // No command in a snapshot where this socket was current, or none at all
  // because it was not: the runner row says which.
  const held =
    rows.at(0) ??
    (
      await db
        .select({ backgroundStops: runner.backgroundStops })
        .from(runner)
        .where(current)
        .limit(1)
    ).at(0);
  if (held === undefined) {
    return { type: "superseded" };
  }
  return {
    type: "current",
    backgroundStops: answerableBackgroundStops(held.backgroundStops, now),
    commands: rows.map(
      ({ id, runId, kind, payload, chatThreadId, workspaceIds }) => ({
        id,
        runId,
        kind,
        payload,
        tokenKind: tokenKindOf(chatThreadId),
        workspaceIds: workspaceIds.map(brandPersistedWorkspaceId),
      }),
    ),
  };
};

type StartsSendingOptions = SessionOptions & {
  runIds: readonly string[];
  now: Date;
};

type StartsSending =
  | { type: "superseded" }
  /** The runs still open and allowed out, each now recorded as delivered. */
  | { type: "current"; open: ReadonlySet<string> };

/**
 * The send boundary of a page of `run.start`s, checked right before its
 * frames go out: whether this socket is still its key's connected one (a
 * relink retires it), and which of the runs are still open with every matter
 * they hold still reached by their member. Those runs record that they are
 * delivered, since their computer may be running them from then on; the first
 * record is kept.
 */
export const markRunStartsSending = async (
  db: DesktopRunnerDb,
  { binding, sessionId, runIds, now }: StartsSendingOptions,
): Promise<StartsSending> => {
  const current = and(
    runnerKey(binding),
    eq(runner.sessionId, sessionId),
    eq(runner.connection, "connected"),
  );
  // A page without a start has nothing to fence: its read matched this
  // socket's connected session already.
  if (runIds.length === 0) {
    return { type: "current", open: new Set<string>() };
  }
  // A relink ends the run's row in its own transaction; this update waits
  // for that row and then finds it ended, so no ended run is marked.
  // audit: skip - runner socket bookkeeping; the run's caller audits the work
  const marked = await db
    .update(runs)
    .set({
      deliveredAt: sql`coalesce(${runs.deliveredAt}, ${now}::timestamptz)`,
    })
    .where(
      and(
        inArray(runs.runId, [...runIds]),
        boundTo(binding),
        inArray(runs.state, DESKTOP_RUNNER_OPEN_RUN_STATES),
        runReachesItsMattersSql(),
        exists(
          db
            .select({ one: sql`1` })
            .from(runner)
            .where(current),
        ),
      ),
    )
    .returning({ runId: runs.runId });
  const open = new Set(marked.map(({ runId }) => runId));
  if (open.size === runIds.length) {
    return { type: "current", open };
  }
  // Some start was not marked: its run ended or lost a matter, or this socket
  // is no longer current; the runner row says which.
  const [row] = await db
    .select({ sessionId: runner.sessionId })
    .from(runner)
    .where(current)
    .limit(1);
  return row === undefined ? { type: "superseded" } : { type: "current", open };
};

/**
 * The runs of a page whose `run.start` was recorded as delivered at `now`
 * but never went out (the socket closed or filled up first): they are not
 * delivered, so they keep the short pickup window.
 */
export const releaseUnsentRunStarts = async (
  db: DesktopRunnerDb,
  {
    binding,
    runIds,
    now,
  }: { binding: RunnerBinding; runIds: readonly string[]; now: Date },
) => {
  if (runIds.length === 0) {
    return;
  }
  // audit: skip - runner socket bookkeeping; the run's caller audits the work
  await db
    .update(runs)
    .set({ deliveredAt: null })
    .where(
      and(
        inArray(runs.runId, [...runIds]),
        boundTo(binding),
        sql`${runs.deliveredAt} = ${now}::timestamptz`,
      ),
    );
};

type QueuedCommandsOptions = {
  instanceId: string;
  /** Resume after this socket, so successive sweeps page across every one. */
  afterSessionId: string | null;
  limit: number;
};

type QueuedCommands = {
  readonly sessionId: string;
  /** The newest command queued for the socket's open runs. */
  readonly newestCommandId: number;
};

/**
 * The connected sockets this API task holds whose open runs have commands,
 * each with its newest command, in socket order after `afterSessionId`. A
 * socket that has not sent through that command is one a lost doorbell ring
 * left waiting, however long ago the command was queued.
 */
export const readNewestQueuedCommands = async (
  db: Pick<DesktopRunnerDb, "select">,
  { instanceId, afterSessionId, limit }: QueuedCommandsOptions,
): Promise<QueuedCommands[]> =>
  (
    await db
      .select({
        sessionId: runner.sessionId,
        newestCommandId: max(desktopRunnerCommands.id),
      })
      .from(runner)
      .innerJoin(
        runs,
        and(
          eq(runs.userId, runner.userId),
          eq(runs.organizationId, runner.organizationId),
          eq(runs.desktopId, runner.desktopId),
          eq(runs.deviceJkt, runner.deviceJkt),
        ),
      )
      .innerJoin(
        desktopRunnerCommands,
        eq(desktopRunnerCommands.runId, runs.runId),
      )
      .where(
        and(
          eq(runner.instanceId, instanceId),
          eq(runner.connection, "connected"),
          inArray(runs.state, DESKTOP_RUNNER_OPEN_RUN_STATES),
          afterSessionId === null
            ? undefined
            : gt(runner.sessionId, afterSessionId),
        ),
      )
      .groupBy(runner.sessionId)
      .orderBy(asc(runner.sessionId))
      .limit(limit)
  ).map(({ sessionId, newestCommandId }) => ({
    sessionId,
    // The inner join gives every group at least one command.
    newestCommandId:
      newestCommandId ?? panic("A queued socket group has no command"),
  }));

type ReadyRunnersOptions = {
  userId: SafeId<"user">;
  organizationId: SafeId<"organization">;
  seenSince: Date;
  limit: number;
};

export type ConnectedRunner = {
  readonly desktopId: string;
  readonly deviceJkt: string;
  readonly sessionId: string;
  readonly instanceId: string;
  readonly lastSeenAt: Date;
  readonly harnesses: readonly DesktopRunnerHarnessReport[];
  readonly linkedFolders: readonly DesktopRunnerLinkedFolder[];
  /** Linked folders the member let runs work in. */
  readonly approvedFolderIds: readonly string[];
  /** What the desktop said it can do beside running harnesses. */
  readonly capabilities: readonly DesktopRunnerCapability[];
};

/** Whether the member a row of `owner`'s table names has a connected runner. */
export const connectedRunnerExists = (
  db: Pick<DesktopRunnerDb, "select">,
  owner: { organizationId: AnyColumn; userId: AnyColumn },
) =>
  exists(
    db
      .select({ desktopId: runner.desktopId })
      .from(runner)
      .where(
        and(
          eq(runner.organizationId, owner.organizationId),
          eq(runner.userId, owner.userId),
          eq(runner.connection, "connected"),
        ),
      ),
  );

/** A member's connected runners seen since `seenSince`, most recent first. */
export const readConnectedRunners = async (
  db: Pick<DesktopRunnerDb, "select">,
  { userId, organizationId, seenSince, limit }: ReadyRunnersOptions,
): Promise<ConnectedRunner[]> => {
  const rows = await db
    .select({
      desktopId: runner.desktopId,
      deviceJkt: runner.deviceJkt,
      sessionId: runner.sessionId,
      instanceId: runner.instanceId,
      lastSeenAt: runner.lastSeenAt,
      harnesses: runner.harnesses,
      linkedFolders: runner.linkedFolders,
      approvedFolderIds: runner.approvedFolderIds,
      capabilities: runner.capabilities,
    })
    .from(runner)
    .where(
      and(
        eq(runner.userId, userId),
        eq(runner.organizationId, organizationId),
        eq(runner.connection, "connected"),
        sql`${runner.lastSeenAt} >= ${seenSince}::timestamptz`,
      ),
    )
    .orderBy(desc(runner.lastSeenAt), asc(runner.desktopId))
    .limit(limit);
  return rows.map((row) => ({
    ...row,
    harnesses: storedHarnessReports(row.harnesses),
    linkedFolders: storedLinkedFolders(row.linkedFolders),
    capabilities: row.capabilities.filter(isDesktopRunnerCapability),
  }));
};

export type RunOwner = {
  readonly userId: SafeId<"user">;
  readonly organizationId: SafeId<"organization">;
};

/**
 * The chat turn a run is started for. The turn reads the run; the run lives
 * as long as the turn holds it (`CHAT_TURN_RUN_ENDING_STATUSES`).
 */
export type ChatRunBinding = {
  readonly threadId: SafeId<"chatThread">;
  readonly turnId: SafeId<"chatTurn">;
};

type InsertRunOptions = {
  owner: RunOwner;
  runId: string;
  desktopId: string;
  harness: AgentHarness;
  harnessVersion: string;
  model: string;
  reasoningEffort: DesktopRunnerReasoningEffort | null;
  /**
   * What the run is. A chat run asks for an approval mode the harness
   * offers, and a limited network only of a computer whose protocol and
   * harness keep one; a completion run asks for none, and goes only to a
   * computer whose harness takes completion runs.
   */
  run:
    | {
        kind: "chat";
        approvals: DesktopRunnerApprovalMode;
        network: DesktopRunnerNetworkPolicy;
      }
    /** With files, its harness must also take a completion's files. */
    | {
        kind: "completion";
        attachments: boolean;
        maxOpenCompletions?: number;
      };
  workspaceIds: readonly SafeId<"workspace">[];
  /** The folder linked on the computer the run works in, if any. */
  linkedFolderId: string | null;
  /** The chat turn that starts and reads the run, when one does. */
  chat?: ChatRunBinding | null;
  /** The document the run may suggest changes to, if any. */
  openDocument?: ChatLocalRunDocument | null;
  /**
   * The `run.start` as stored: `withNote` when a restore of the chat's folder
   * was not told to an accepted run yet, chosen inside the admission.
   */
  payload: { plain: object; withNote: object };
  now: Date;
  leaseMs: number;
  seenSince: Date;
};

/** Where an assigned run's doorbell rings. */
export type RunHolder = {
  readonly sessionId: string;
  readonly instanceId: string;
};

export type InsertedRun =
  | { type: "assigned"; holder: RunHolder }
  | { type: "completion_busy" }
  | { type: "no_computer" }
  | {
      type: "harness_unavailable";
      report: DesktopRunnerHarnessReport | null;
    }
  | { type: "model_unavailable" }
  | { type: "reasoning_effort_unavailable" }
  | { type: "approvals_unavailable" }
  /**
   * The organization limits the run's network and the computer's protocol or
   * harness cannot keep to the limit.
   */
  | { type: "network_policy_unavailable" }
  /** The chat's folder is being restored on its computer. */
  | { type: "folder_busy" }
  /**
   * The linked folder is not reported available by the computer, or the
   * member has not let runs work in it.
   */
  | { type: "folder_unavailable" };

const runKindRefusal = (
  run: InsertRunOptions["run"],
  protocol: number,
  report: Extract<DesktopRunnerHarnessReport, { state: "ready" }>,
): Extract<
  InsertedRun,
  {
    type:
      | "harness_unavailable"
      | "approvals_unavailable"
      | "network_policy_unavailable";
  }
> | null => {
  if (
    run.kind === "completion" &&
    (!report.capabilities.includes("completion") ||
      (run.attachments &&
        !report.capabilities.includes("completion_attachments")))
  ) {
    return { type: "harness_unavailable", report };
  }
  if (
    run.kind === "chat" &&
    (!report.approvalModes.includes(run.approvals) ||
      !networkAllowsApprovals(run.network, run.approvals))
  ) {
    return { type: "approvals_unavailable" };
  }
  // An older computer would drop the limit it cannot read, so a limited run
  // goes only where both the protocol and the harness keep it.
  if (
    run.kind === "chat" &&
    !takesDesktopRunnerNetwork(run.network, protocol, report.capabilities)
  ) {
    return { type: "network_policy_unavailable" };
  }
  return null;
};

/**
 * Bind a new run to a connected runner and queue its `run.start`, both or
 * neither. The runner must report the harness ready at the requested version
 * with the requested model and approval mode. The caller mints the run id, so nothing here
 * answers for a run id another tenant holds.
 */
export const insertAssignedRun = async (
  db: DesktopRunnerDb,
  options: InsertRunOptions,
): Promise<InsertedRun> =>
  await withAggregateTransaction(db, async (tx) => {
    const { owner, runId, desktopId, harness, harnessVersion, now } = options;
    // Serialized with the account's restore requests and settlements, so a
    // restore is either pending here (refused below) or settled and noted.
    await withAggregateLock({
      aggregate: "desktopRunnerCapacity",
      id: { organizationId: owner.organizationId, userId: owner.userId },
      tx,
    });
    if (
      options.run.kind === "completion" &&
      (await countOpenCompletionRuns(tx, owner)) >=
        (options.run.maxOpenCompletions ?? MAX_OPEN_COMPLETIONS_PER_MEMBER)
    ) {
      return { type: "completion_busy" };
    }
    const [target] = await tx
      .select({
        deviceJkt: runner.deviceJkt,
        sessionId: runner.sessionId,
        instanceId: runner.instanceId,
        protocol: runner.protocol,
        harnesses: runner.harnesses,
        linkedFolders: runner.linkedFolders,
        approvedFolderIds: runner.approvedFolderIds,
      })
      .from(runner)
      .where(
        and(
          eq(runner.userId, owner.userId),
          eq(runner.organizationId, owner.organizationId),
          eq(runner.desktopId, desktopId),
          eq(runner.connection, "connected"),
          sql`${runner.lastSeenAt} >= ${options.seenSince}::timestamptz`,
        ),
      )
      // Another device key may name the same installation; the newest wins.
      .orderBy(desc(runner.lastSeenAt))
      .limit(1);
    if (target === undefined) {
      return { type: "no_computer" };
    }
    const report =
      storedHarnessReports(target.harnesses).find(({ id }) => id === harness) ??
      null;
    if (report?.state !== "ready" || report.version !== harnessVersion) {
      return { type: "harness_unavailable", report };
    }
    const model = report.models.find(({ id }) => id === options.model);
    if (model === undefined) {
      return { type: "model_unavailable" };
    }
    if (
      options.reasoningEffort !== null &&
      !model.reasoningEfforts.includes(options.reasoningEffort)
    ) {
      return { type: "reasoning_effort_unavailable" };
    }
    const { run } = options;
    const refusal = runKindRefusal(run, target.protocol, report);
    if (refusal !== null) {
      return refusal;
    }
    const { linkedFolderId } = options;
    if (
      linkedFolderId !== null &&
      (!target.approvedFolderIds.includes(linkedFolderId) ||
        storedLinkedFolders(target.linkedFolders).find(
          ({ id }) => id === linkedFolderId,
        )?.state !== "available")
    ) {
      return { type: "folder_unavailable" };
    }
    // A restore of the chat's folder that its computer may still act on: the
    // run would work in files about to change. The computer refuses such a
    // run too, for a restore asked while this one is stored.
    const chat = options.chat ?? null;
    if (
      chat !== null &&
      (await hasPendingFolderRestore(tx, {
        owner,
        threadId: chat.threadId,
        desktopId,
        deviceJkt: target.deviceJkt,
        now,
      }))
    ) {
      return { type: "folder_busy" };
    }
    const noted =
      chat !== null &&
      (await hasUnnotedFolderRestore(tx, { owner, threadId: chat.threadId }));
    // audit: skip - runner socket bookkeeping; the run's caller audits the work
    await tx.insert(runs).values({
      runId,
      userId: owner.userId,
      organizationId: owner.organizationId,
      desktopId,
      deviceJkt: target.deviceJkt,
      harness,
      harnessVersion,
      kind: run.kind,
      workspaceIds: [...options.workspaceIds],
      linkedFolderId,
      chatThreadId: options.chat?.threadId ?? null,
      chatTurnId: options.chat?.turnId ?? null,
      openDocument: options.openDocument ?? null,
      state: "assigned",
      leaseExpiresAt: leaseUntil(now, options.leaseMs),
      createdAt: now,
      updatedAt: now,
    });
    await tx.insert(desktopRunnerCommands).values({
      runId,
      kind: "run.start",
      commandKey: runId,
      payload: noted ? options.payload.withNote : options.payload.plain,
    });
    if (noted) {
      await carryFolderRestoreNotes(tx, {
        owner,
        threadId: chat.threadId,
        runId,
      });
    }
    return {
      type: "assigned",
      holder: { sessionId: target.sessionId, instanceId: target.instanceId },
    };
  });

/**
 * The one write that queues commands a caller checked: a repeat of a key
 * is skipped. The ids of the rows written.
 */
const insertCommandRows = async (
  tx: Pick<Transaction, "insert">,
  rows: (typeof desktopRunnerCommands.$inferInsert)[],
) =>
  // audit: skip - runner socket bookkeeping; the run's caller audits the work
  await tx
    .insert(desktopRunnerCommands)
    .values(rows)
    .onConflictDoNothing()
    .returning({ id: desktopRunnerCommands.id });

type InsertCommandOptions = {
  owner: RunOwner;
  runId: string;
  kind: Exclude<DesktopRunnerCommandKind, "run.start">;
  commandKey: string;
  payload: object;
  /**
   * The request an answer names, and the stored message that asked it: an
   * approval answers a `run.approval_request`, question answers the
   * `run.event` that paused for the question.
   */
  answers: AnsweredRequest | null;
  limits: Pick<DesktopRunnerLimits, "maxCommandsPerRun">;
};

export type AnsweredRequest = {
  requestId: string;
  /** Whether the answer lets the one call its card asked about run. */
  approvesCall: boolean;
  askedBy: Exclude<DesktopRunnerEventType, "run.finished">;
};

export type InsertedCommand =
  | { type: "queued"; holder: RunHolder | null }
  | { type: "duplicate" }
  | { type: "run_not_found" }
  | { type: "run_ended"; state: DesktopRunnerRunState }
  /** The run asked no request of that kind under that id. */
  | { type: "not_requested" }
  /** The run holds as many commands as one run may. */
  | { type: "command_limit" };

/**
 * Queue one command for an open run of `owner`. The command key makes a
 * repeat a duplicate, also once the run holds its cap; the holder is returned
 * only while its socket is open.
 */
export const insertRunCommand = async (
  db: DesktopRunnerDb,
  options: InsertCommandOptions,
): Promise<InsertedCommand> =>
  await withAggregateTransaction(db, async (tx) => {
    const { owner, runId } = options;
    // Commands for the account's runs are serialized from the cap count
    // through the insert, so concurrent commands never pass a run's cap
    // together.
    await withAggregateLock({
      aggregate: "desktopRunnerCapacity",
      id: { organizationId: owner.organizationId, userId: owner.userId },
      tx,
    });
    const [run] = await tx
      .select({
        state: runs.state,
        sessionId: runner.sessionId,
        instanceId: runner.instanceId,
        connection: runner.connection,
      })
      .from(runs)
      .innerJoin(
        runner,
        and(
          eq(runner.userId, runs.userId),
          eq(runner.organizationId, runs.organizationId),
          eq(runner.desktopId, runs.desktopId),
          eq(runner.deviceJkt, runs.deviceJkt),
        ),
      )
      .where(
        and(
          eq(runs.runId, runId),
          eq(runs.userId, owner.userId),
          eq(runs.organizationId, owner.organizationId),
        ),
      )
      .limit(1);
    if (run === undefined) {
      return { type: "run_not_found" };
    }
    if (!DESKTOP_RUNNER_OPEN_RUN_STATES.some((state) => state === run.state)) {
      return { type: "run_ended", state: run.state };
    }
    const [repeat] = await tx
      .select({ id: desktopRunnerCommands.id })
      .from(desktopRunnerCommands)
      .where(
        and(
          eq(desktopRunnerCommands.runId, runId),
          eq(desktopRunnerCommands.kind, options.kind),
          eq(desktopRunnerCommands.commandKey, options.commandKey),
        ),
      )
      .limit(1);
    if (repeat !== undefined) {
      return { type: "duplicate" };
    }
    const [queued] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(desktopRunnerCommands)
      .where(eq(desktopRunnerCommands.runId, runId));
    // A stop always reaches the computer: a run at its cap must still end.
    // Its key is the run, so the duplicate check above keeps it to one each.
    const stops =
      options.kind === "run.interrupt" || options.kind === "run.cancel";
    if (!stops && (queued?.count ?? 0) >= options.limits.maxCommandsPerRun) {
      return { type: "command_limit" };
    }
    if (options.answers !== null) {
      const [request] = await tx
        .select({ seq: desktopRunnerEvents.seq })
        .from(desktopRunnerEvents)
        .where(
          and(
            eq(desktopRunnerEvents.runId, runId),
            eq(desktopRunnerEvents.requestId, options.answers.requestId),
            eq(desktopRunnerEvents.type, options.answers.askedBy),
          ),
        )
        .limit(1);
      if (request === undefined) {
        return { type: "not_requested" };
      }
    }
    const inserted = await insertCommandRows(tx, [
      {
        runId,
        kind: options.kind,
        commandKey: options.commandKey,
        payload: options.payload,
      },
    ]);
    if (inserted.length === 0) {
      return { type: "duplicate" };
    }
    if (options.answers?.approvesCall === true) {
      await approveToolGrant(tx, {
        runId,
        requestId: options.answers.requestId,
      });
    }
    return {
      type: "queued",
      holder:
        run.connection === "connected"
          ? { sessionId: run.sessionId, instanceId: run.instanceId }
          : null,
    };
  });

/** Most open runs one account holds: each computer's held runs, at most. */
const MAX_OPEN_RUNS_PER_ACCOUNT = (
  limits: Pick<DesktopRunnerLimits, "maxRunnersPerAccount">,
) => limits.maxRunnersPerAccount * MAX_HELD_RUNS;

type QueueSiteGrantsOptions = {
  owner: RunOwner;
  /** The id the queued set is sent under, the same for every run. */
  revision: string;
  limits: Pick<
    DesktopRunnerLimits,
    "maxCommandsPerRun" | "maxRunnersPerAccount"
  >;
  /**
   * The message each run is sent, checked before it is queued: the
   * contract's shape, and one frame's size.
   */
  compose: (message: {
    runId: string;
    revision: string;
    origins: readonly string[];
  }) => object;
};

export type QueuedSiteGrants = {
  /** The member's website approvals as queued, by origin. */
  readonly origins: readonly string[];
  /** Runs the set was queued for, after the sets queued for them before. */
  readonly queued: readonly string[];
  /** Open runs that hold as many commands as one run may: sent nothing. */
  readonly full: readonly string[];
  /** The open sockets holding the runs it was queued for, once each. */
  readonly holders: readonly RunHolder[];
};

/**
 * Queue the member's website approvals, read as they stand now, for every
 * run of `owner` that is still open, after the sets queued for it before.
 * Every set stays queued: the computer takes each in order and tells what a
 * set no longer holds from the one before it, so a revoke reaches the run
 * even when the computer was away for the change before it. Taken under the
 * member's approvals lock, so of two changes the one that reads last queues
 * last, and the set every run ends with is the stored one. A run that holds
 * as many commands as one run may is left out and reported.
 */
export const queueRunSiteGrants = async (
  db: DesktopRunnerDb,
  { owner, revision, limits, compose }: QueueSiteGrantsOptions,
): Promise<QueuedSiteGrants> =>
  await withAggregateTransaction(db, async (tx) => {
    const id = {
      organizationId: owner.organizationId,
      userId: owner.userId,
    };
    await withAggregateLock({ aggregate: "chatToolGrants", id, tx });
    await withAggregateLock({ aggregate: "desktopRunnerCapacity", id, tx });
    const stored = await readBounded(
      tx
        .select({ origin: chatBrowserSiteGrants.origin })
        .from(chatBrowserSiteGrants)
        .where(
          and(
            eq(chatBrowserSiteGrants.organizationId, owner.organizationId),
            eq(chatBrowserSiteGrants.userId, owner.userId),
          ),
        )
        .orderBy(asc(chatBrowserSiteGrants.origin)),
      BROWSER_SITE_GRANTS_MAX,
    );
    // Creation refuses past the cap under the same lock.
    if (stored.type === "overflow") {
      return panic("Stored browser site grants exceed their per-user cap");
    }
    const origins = stored.rows.map(({ origin }) => origin);
    const open = await readBounded(
      tx
        .select({
          runId: runs.runId,
          sessionId: runner.sessionId,
          instanceId: runner.instanceId,
          connection: runner.connection,
        })
        .from(runs)
        .innerJoin(
          runner,
          and(
            eq(runner.userId, runs.userId),
            eq(runner.organizationId, runs.organizationId),
            eq(runner.desktopId, runs.desktopId),
            eq(runner.deviceJkt, runs.deviceJkt),
          ),
        )
        .where(
          and(
            eq(runs.userId, owner.userId),
            eq(runs.organizationId, owner.organizationId),
            inArray(runs.state, DESKTOP_RUNNER_OPEN_RUN_STATES),
          ),
        )
        .orderBy(asc(runs.runId)),
      MAX_OPEN_RUNS_PER_ACCOUNT(limits),
    );
    // Each computer holds at most its held runs, and an account at most its
    // computers.
    if (open.type === "overflow") {
      return panic("An account holds more open runs than its computers may");
    }
    if (open.rows.length === 0) {
      return { origins, queued: [], full: [], holders: [] };
    }
    const runIds = open.rows.map(({ runId }) => runId);
    const counts = new Map(
      (
        await tx
          .select({
            runId: desktopRunnerCommands.runId,
            count: sql<number>`count(*)::int`,
          })
          .from(desktopRunnerCommands)
          .where(inArray(desktopRunnerCommands.runId, runIds))
          .groupBy(desktopRunnerCommands.runId)
      ).map(({ runId, count }) => [runId, count]),
    );
    const roomy = open.rows.filter(
      ({ runId }) => (counts.get(runId) ?? 0) < limits.maxCommandsPerRun,
    );
    const roomyIds = new Set(roomy.map(({ runId }) => runId));
    if (roomy.length > 0) {
      await insertCommandRows(
        tx,
        roomy.map(({ runId }) => ({
          runId,
          kind: "run.site_grants" as const,
          commandKey: revision,
          payload: compose({ runId, revision, origins }),
        })),
      );
    }
    const holders = new Map<string, RunHolder>();
    for (const run of roomy) {
      if (run.connection === "connected") {
        holders.set(run.sessionId, {
          sessionId: run.sessionId,
          instanceId: run.instanceId,
        });
      }
    }
    return {
      origins,
      queued: roomy.map(({ runId }) => runId),
      full: runIds.filter((runId) => !roomyIds.has(runId)),
      holders: [...holders.values()],
    };
  });

type ReadRunOptions = { owner: RunOwner; runId: string };

export type DesktopRunnerRunView = {
  readonly runId: string;
  readonly desktopId: string;
  readonly harness: AgentHarness;
  readonly harnessVersion: string;
  readonly state: DesktopRunnerRunState;
  readonly outcome: (typeof runs.$inferSelect)["outcome"];
  readonly rejectReason: (typeof runs.$inferSelect)["rejectReason"];
  readonly harnessSessionId: string | null;
  readonly ackSeq: number;
  readonly leaseExpiresAt: Date;
  readonly createdAt: Date;
  /** When `run.start` was first written to a socket; `null` while never. */
  readonly deliveredAt: Date | null;
  /** Why the API ended it as `lost`, where it knows. */
  readonly lostReason: DesktopRunnerLostReason | null;
  /** When the computer accepted the run; `null` while none picked it up. */
  readonly acceptedAt: Date | null;
};

/** One run of `owner`, or `null` when it has none by that id. */
export const readRun = async (
  db: Pick<DesktopRunnerDb, "select">,
  { owner, runId }: ReadRunOptions,
): Promise<DesktopRunnerRunView | null> =>
  (
    await db
      .select({
        runId: runs.runId,
        desktopId: runs.desktopId,
        harness: runs.harness,
        harnessVersion: runs.harnessVersion,
        state: runs.state,
        outcome: runs.outcome,
        rejectReason: runs.rejectReason,
        harnessSessionId: runs.harnessSessionId,
        ackSeq: runs.ackSeq,
        leaseExpiresAt: runs.leaseExpiresAt,
        createdAt: runs.createdAt,
        deliveredAt: runs.deliveredAt,
        lostReason: runs.lostReason,
        acceptedAt: runs.acceptedAt,
      })
      .from(runs)
      .where(
        and(
          eq(runs.runId, runId),
          eq(runs.userId, owner.userId),
          eq(runs.organizationId, owner.organizationId),
        ),
      )
      .limit(1)
  ).at(0) ?? null;

/**
 * The chat thread of the owner's run that is still going; `null` for a run of
 * someone else, one that ended, or one no chat started. What a run's token may
 * write is read from here, never from the request.
 */
export const readOpenRunChatThread = async (
  db: Pick<DesktopRunnerDb, "select">,
  { owner, runId }: ReadRunOptions,
): Promise<SafeId<"chatThread"> | null> => {
  const chatThreadId = (
    await db
      .select({ chatThreadId: runs.chatThreadId })
      .from(runs)
      .where(
        and(
          eq(runs.runId, runId),
          eq(runs.userId, owner.userId),
          eq(runs.organizationId, owner.organizationId),
          inArray(runs.state, DESKTOP_RUNNER_OPEN_RUN_STATES),
        ),
      )
      .limit(1)
  ).at(0)?.chatThreadId;
  return chatThreadId === null || chatThreadId === undefined
    ? null
    : brandPersistedChatThreadId(chatThreadId);
};

type ReadRunOutputFileOptions = {
  owner: RunOwner;
  chatThreadId: SafeId<"chatThread">;
  fileId: SafeId<"userFile">;
};

/**
 * A stored file as a run's chat may show it; `null` unless it is the owner's
 * and in this thread of the owner's organization. A computer's report names a
 * file; this decides whether the chat gets one.
 */
export const readRunOutputFile = async (
  db: Pick<DesktopRunnerDb, "select">,
  { owner, chatThreadId, fileId }: ReadRunOutputFileOptions,
) =>
  (
    await db
      .select({
        id: userFiles.id,
        fileName: userFiles.fileName,
        mimeType: userFiles.mimeType,
        sizeBytes: userFiles.sizeBytes,
        placeholder: userFiles.placeholder,
        scanWarnings: userFiles.scanWarnings,
      })
      .from(userFiles)
      .innerJoin(chatThreads, eq(chatThreads.id, userFiles.threadId))
      .where(
        and(
          eq(userFiles.id, fileId),
          eq(userFiles.userId, owner.userId),
          eq(userFiles.threadId, chatThreadId),
          eq(chatThreads.userId, owner.userId),
          eq(chatThreads.organizationId, owner.organizationId),
        ),
      )
      .limit(1)
  ).at(0) ?? null;

type ReadEventsOptions = ReadRunOptions & { afterSeq: number; limit: number };

export type StoredRunEvent = {
  readonly seq: number;
  readonly message: unknown;
};

/** A run's stored messages after `afterSeq`, in sequence order. */
export const readStoredRunEvents = async (
  db: Pick<DesktopRunnerDb, "select">,
  { owner, runId, afterSeq, limit }: ReadEventsOptions,
): Promise<StoredRunEvent[]> =>
  await db
    .select({
      seq: desktopRunnerEvents.seq,
      message: desktopRunnerEvents.message,
    })
    .from(desktopRunnerEvents)
    .innerJoin(runs, eq(runs.runId, desktopRunnerEvents.runId))
    .where(
      and(
        eq(desktopRunnerEvents.runId, runId),
        eq(runs.userId, owner.userId),
        eq(runs.organizationId, owner.organizationId),
        gt(desktopRunnerEvents.seq, afterSeq),
      ),
    )
    .orderBy(asc(desktopRunnerEvents.seq))
    .limit(limit);

/** The runs of the owner's chat, each with the runner row it is bound to. */
const ofThread = (owner: RunOwner, threadId: SafeId<"chatThread">) =>
  and(
    eq(runs.chatThreadId, threadId),
    eq(runs.userId, owner.userId),
    eq(runs.organizationId, owner.organizationId),
  );
const onItsRunner = and(
  eq(runner.userId, runs.userId),
  eq(runner.organizationId, runs.organizationId),
  eq(runner.desktopId, runs.desktopId),
  eq(runner.deviceJkt, runs.deviceJkt),
);
/** The computer is connected and was seen since `freshSince`. */
const isPresent = (freshSince: Date) =>
  sql<boolean>`(${runner.connection} = 'connected' AND ${runner.lastSeenAt} >= ${freshSince}::timestamptz)`;
const takesBackgroundStop = sql<boolean>`${"background_stop" satisfies DesktopRunnerCapability} = ANY(${runner.capabilities})`;

type ThreadBackgroundOptions = {
  owner: RunOwner;
  threadId: SafeId<"chatThread">;
  freshSince: Date;
  now: Date;
};

/**
 * What a chat's runs left running in the background on the member's
 * computers, as each computer last reported it, and how a stop of it goes. A
 * computer counts while its socket is connected and was seen since
 * `freshSince`, or while it owes the answer to a stop: work the member asked
 * to end is never shown as ended because the computer went away. The database
 * sums the runs, so the read is one row however many runs the chat holds; the
 * total stops at `DESKTOP_RUNNER_MAX_BACKGROUND_TASKS`.
 */
export const readThreadBackgroundTasks = async (
  db: Pick<DesktopRunnerDb, "select">,
  { owner, threadId, freshSince, now }: ThreadBackgroundOptions,
): Promise<ChatBackgroundTasks> => {
  const present = isPresent(freshSince);
  const askedAt = sql`(${runner.backgroundStops} ->> ${runs.runId}::text)::timestamptz`;
  const inTime = sql`${askedAt} >= ${backgroundStopsSince(now)}::timestamptz`;
  const some = (condition: SQL) =>
    sql<boolean>`coalesce(bool_or(${condition}), false)`;
  const [row] = await db
    .select({
      count: sql<number>`least(coalesce(sum((${runner.backgroundTasks} ->> ${runs.runId}::text)::integer), 0), ${DESKTOP_RUNNER_MAX_BACKGROUND_TASKS})::int`,
      stopping: some(sql`${askedAt} IS NOT NULL AND ${inTime}`),
      failed: some(
        sql`${askedAt} IS NOT NULL AND NOT ${inTime} AND ${present}`,
      ),
      available: some(
        sql`${askedAt} IS NULL AND ${present} AND ${takesBackgroundStop}`,
      ),
      undelivered: some(
        sql`${askedAt} IS NOT NULL AND NOT ${inTime} AND NOT ${present}`,
      ),
    })
    .from(runs)
    .innerJoin(runner, onItsRunner)
    .where(
      and(
        ofThread(owner, threadId),
        sql`${runner.backgroundTasks} ->> ${runs.runId}::text IS NOT NULL`,
        or(present, sql`${askedAt} IS NOT NULL`),
      ),
    );
  if (row === undefined) {
    return { count: 0, stop: "unavailable" };
  }
  // A chat's work is on one computer in all but rare cases; where it is on
  // more, what the member can still do comes before what they cannot.
  const stop =
    (["stopping", "failed", "available", "undelivered"] as const).find(
      (status) => row[status],
    ) ?? "unavailable";
  return { count: row.count, stop };
};

/**
 * Ask every computer that can to end what the chat's runs left running on
 * it, and answer the sockets to ring. Only runs of the owner's own chat are
 * named, each on the computer it is bound to. A run already asked about
 * within the time it has to answer is not asked again; one whose time ran
 * out is.
 */
export const requestThreadBackgroundStop = async (
  db: DesktopRunnerDb,
  { owner, threadId, freshSince, now }: ThreadBackgroundOptions,
): Promise<RunHolder[]> => {
  const due = sql`(SELECT jsonb_object_agg(${runs.runId}::text, ${now.toISOString()}::text) FROM ${runs} WHERE ${and(
    ofThread(owner, threadId),
    onItsRunner,
    sql`${runner.backgroundTasks} ->> ${runs.runId}::text IS NOT NULL`,
    sql`coalesce((${runner.backgroundStops} ->> ${runs.runId}::text)::timestamptz < ${backgroundStopsSince(now)}::timestamptz, true)`,
  )})`;
  return await withAggregateTransaction(db, async (tx) => {
    // A claim carries the stops an earlier socket held: one asked for
    // meanwhile waits for it, so it is not lost with that socket.
    await withAggregateLock({
      aggregate: "desktopRunnerCapacity",
      id: { organizationId: owner.organizationId, userId: owner.userId },
      tx,
    });
    // audit: skip - the member ends work of their own run on their own computer
    return await tx
      .update(runner)
      .set({ backgroundStops: sql`${runner.backgroundStops} || ${due}` })
      .where(
        and(
          eq(runner.userId, owner.userId),
          eq(runner.organizationId, owner.organizationId),
          isPresent(freshSince),
          takesBackgroundStop,
          sql`${due} IS NOT NULL`,
        ),
      )
      .returning({
        sessionId: runner.sessionId,
        instanceId: runner.instanceId,
      });
  });
};

type MemberRunnersOptions = { owner: RunOwner; limit: number };

export type MemberRunner = {
  readonly desktopId: string;
  /** The stella desktop release its last hello named. */
  readonly appVersion: string;
  readonly connected: boolean;
  readonly lastSeenAt: Date;
  readonly harnesses: readonly DesktopRunnerHarnessReport[];
  readonly linkedFolders: readonly DesktopRunnerLinkedFolder[];
  /** Linked folders the member let runs work in. */
  readonly approvedFolderIds: readonly string[];
};

/**
 * The runners of `owner`, connected or not, most recently seen first: one
 * per installation, its newest device key. An account holds at most
 * `maxRunnersPerAccount` rows, which `limit` is expected to cover.
 */
export const readMemberRunners = async (
  db: Pick<DesktopRunnerDb, "select">,
  { owner, limit }: MemberRunnersOptions,
): Promise<MemberRunner[]> => {
  const rows = await db
    .select({
      desktopId: runner.desktopId,
      appVersion: runner.appVersion,
      connection: runner.connection,
      lastSeenAt: runner.lastSeenAt,
      harnesses: runner.harnesses,
      linkedFolders: runner.linkedFolders,
      approvedFolderIds: runner.approvedFolderIds,
    })
    .from(runner)
    .where(
      and(
        eq(runner.userId, owner.userId),
        eq(runner.organizationId, owner.organizationId),
        ne(runner.connection, "retired"),
      ),
    )
    .orderBy(desc(runner.lastSeenAt), asc(runner.desktopId))
    .limit(limit);
  // Another device key may name the same installation. Routing takes its
  // newest connected key, so that one stands for the installation; without
  // one, the newest key does.
  const byInstallation = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    const kept = byInstallation.get(row.desktopId);
    if (
      kept === undefined ||
      (kept.connection !== "connected" && row.connection === "connected")
    ) {
      byInstallation.set(row.desktopId, row);
    }
  }
  return [...byInstallation.values()].map((row) => ({
    desktopId: row.desktopId,
    appVersion: row.appVersion,
    connected: row.connection === "connected",
    lastSeenAt: row.lastSeenAt,
    harnesses: storedHarnessReports(row.harnesses),
    linkedFolders: storedLinkedFolders(row.linkedFolders),
    approvedFolderIds: row.approvedFolderIds,
  }));
};

type ChatRunSessionOptions = {
  owner: RunOwner;
  /** The thread and the turn about to start on the computer. */
  chat: ChatRunBinding;
  desktopId: string;
  harness: AgentHarness;
  /** What that harness on that computer reports it can do now. */
  capabilities: readonly DesktopRunnerHarnessCapability[];
  /**
   * The linked folder the turn works in, `null` for the chat's own: a
   * harness keeps its sessions per working folder, so a session from
   * another folder is not resumed.
   */
  linkedFolderId: string | null;
};

/**
 * How a turn continues the harness session the chat's earlier turns ran in
 * on its computer: not at all (it hands the harness the chat's own history),
 * the session whole, or a new session holding what the session held through
 * an earlier run's boundary.
 */
export type ChatRunSession =
  | { type: "fresh" }
  | { type: "resume"; sessionId: string }
  | { type: "fork"; sessionId: string; boundary: string }
  /** The session resume would continue was lost: fresh, saying why. */
  | { type: "lost"; reason: DesktopRunnerSessionLossReason };

/**
 * The harness session turn `chat.turnId` continues on this computer and
 * harness, and how.
 *
 * A session holds every turn the runs that continued it were given and
 * answered, so it is continued only while the chat still holds exactly those.
 * - Resume: the newest run of the thread on this computer and harness left
 *   the session, and its turn's answer is still the message right before the
 *   one this turn answers.
 * - Lost: as for a resume, but that run's finish said its session cannot be
 *   resumed. The turn starts fresh and says why; nothing older is resumed
 *   or forked in its place, since that run reached the harness.
 * - Fork: an edit or a regeneration deleted later messages, and the message
 *   right before the one this turn answers is the answer of an earlier run
 *   whose turn completed at a recorded boundary. A session only grows (a
 *   resume appends, a fork writes a new one) and is never cut in place, so
 *   what it held through that boundary is still what that run left, and the
 *   new session holds exactly the chat up to that answer. The session itself
 *   is not changed, so a retried start forks the same prefix again. A point
 *   from before a run that lost its session is not forked.
 * - Fresh, for anything else: an answer from the cloud or from another
 *   computer, harness or folder in its place, or a harness that cannot fork.
 *   A revision since the continued run's turn began of any message before
 *   the one this turn answers starts fresh too, because the session holds
 *   the text it replaced (no revision is accepted while a turn runs). An
 *   edit or a regeneration writes no revision, and the revisions of the
 *   messages it deletes go with them. A fork is another thread and holds no
 *   run, so it starts fresh.
 */
export const readChatRunSession = async (
  db: Pick<DesktopRunnerDb, "select">,
  {
    owner,
    chat,
    desktopId,
    harness,
    capabilities,
    linkedFolderId,
  }: ChatRunSessionOptions,
): Promise<ChatRunSession> => {
  const sameSessions = and(
    eq(runs.chatThreadId, chat.threadId),
    eq(runs.desktopId, desktopId),
    eq(runs.harness, harness),
    eq(runs.userId, owner.userId),
    eq(runs.organizationId, owner.organizationId),
    sql`${runs.linkedFolderId} IS NOT DISTINCT FROM ${linkedFolderId}::uuid`,
  );
  // The run that last wrote the session: a later one resumed it or replaced
  // it, whatever state it ended in. A run records its session id once the
  // session takes its prompt. A run without one is passed over only when it
  // provably never reached the harness: it ended (finished or refused)
  // without naming a session, or no computer picked it up. Any other run
  // without one (lost, or still open) may have reached it before its
  // session id arrived, so it hides the session and the turn starts fresh.
  // A run whose finish said its session is lost reached the harness too.
  const newest = db
    .select({
      state: runs.state,
      harnessSessionId: runs.harnessSessionId,
      harnessSessionLost: runs.harnessSessionLost,
      chatTurnId: runs.chatTurnId,
    })
    .from(runs)
    .where(
      and(
        sameSessions,
        or(
          isNotNull(runs.harnessSessionId),
          isNotNull(runs.harnessSessionLost),
          and(
            ne(runs.state, "finished"),
            ne(runs.state, "rejected"),
            mayHaveReachedComputer,
          ),
        ),
      ),
    )
    .orderBy(desc(runs.createdAt), desc(runs.runId))
    .limit(1)
    .as("newest_run");
  // The thread's messages before the one this turn answers, in the
  // thread's order: what a continued session holds. The boundary is the
  // asking message's own row, read in the database by id.
  const beforeAsking = sql`(${chatMessages.createdAt}, ${chatMessages.id}) < (select m.created_at, m.id from chat_messages m join chat_turns t on t.user_message_id = m.id and t.thread_id = m.thread_id where t.id = ${chat.turnId} and t.thread_id = ${chat.threadId})`;
  // The message right before the one this turn answers: the answer this
  // turn continues.
  const continued = db
    .select({ id: chatMessages.id })
    .from(chatMessages)
    .where(and(eq(chatMessages.threadId, chat.threadId), beforeAsking))
    .orderBy(desc(chatMessages.createdAt), desc(chatMessages.id))
    .limit(1);
  // No message the session holds was revised since the continued turn
  // began; a revision of a message an edit replaced is not in it. Both
  // times are the database's own: the turn's start, read by id.
  const unrevisedSince = (turnId: SQLWrapper) =>
    notExists(
      db
        .select({ id: chatMessageRevisions.id })
        .from(chatMessageRevisions)
        .innerJoin(
          chatMessages,
          and(
            eq(chatMessages.id, chatMessageRevisions.messageId),
            eq(chatMessages.threadId, chatMessageRevisions.threadId),
          ),
        )
        .where(
          and(
            eq(chatMessageRevisions.threadId, chat.threadId),
            beforeAsking,
            sql`${chatMessageRevisions.createdAt} >= (select t.created_at from chat_turns t where t.id = ${turnId})`,
          ),
        ),
    );
  const resumed = (
    await db
      .select({
        harnessSessionId: newest.harnessSessionId,
        harnessSessionLost: newest.harnessSessionLost,
      })
      .from(newest)
      .innerJoin(chatTurns, eq(chatTurns.id, newest.chatTurnId))
      .where(
        and(
          eq(newest.state, "finished"),
          or(
            isNotNull(newest.harnessSessionId),
            isNotNull(newest.harnessSessionLost),
          ),
          eq(chatTurns.threadId, chat.threadId),
          eq(chatTurns.assistantMessageId, sql`(${continued})`),
          unrevisedSince(newest.chatTurnId),
        ),
      )
      .limit(1)
  ).at(0);
  if (resumed !== undefined && resumed.harnessSessionLost !== null) {
    return { type: "lost", reason: resumed.harnessSessionLost };
  }
  if (resumed !== undefined && resumed.harnessSessionId !== null) {
    return { type: "resume", sessionId: resumed.harnessSessionId };
  }
  if (!capabilities.includes("fork")) {
    return { type: "fresh" };
  }
  // A later run that lost its session: whichever session that was, an earlier
  // run may have left the same one, so no point before the loss is forked.
  const lostRuns = alias(runs, "lost_run");
  const lostSince = db
    .select({ runId: lostRuns.runId })
    .from(lostRuns)
    .where(
      and(
        eq(lostRuns.chatThreadId, runs.chatThreadId),
        eq(lostRuns.desktopId, runs.desktopId),
        eq(lostRuns.harness, runs.harness),
        sql`${lostRuns.linkedFolderId} IS NOT DISTINCT FROM ${runs.linkedFolderId}`,
        isNotNull(lostRuns.harnessSessionLost),
        sql`(${lostRuns.createdAt}, ${lostRuns.runId}) > (select r.created_at, r.run_id from desktop_runner_runs r where r.run_id = ${runs.runId})`,
      ),
    );
  // The run whose completed turn answered that message, at the point its
  // turn ended in its session.
  const forked = (
    await db
      .select({
        sessionId: runs.harnessSessionId,
        boundary: runs.harnessBoundary,
      })
      .from(runs)
      .innerJoin(chatTurns, eq(chatTurns.id, runs.chatTurnId))
      .where(
        and(
          sameSessions,
          eq(runs.state, "finished"),
          eq(runs.outcome, "completed"),
          isNotNull(runs.harnessSessionId),
          isNotNull(runs.harnessBoundary),
          notExists(lostSince),
          eq(chatTurns.threadId, chat.threadId),
          eq(chatTurns.assistantMessageId, sql`(${continued})`),
          unrevisedSince(chatTurns.id),
        ),
      )
      .orderBy(desc(runs.createdAt), desc(runs.runId))
      .limit(1)
  ).at(0);
  if (forked === undefined) {
    return { type: "fresh" };
  }
  const { sessionId, boundary } = forked;
  return sessionId === null || boundary === null
    ? { type: "fresh" }
    : { type: "fork", sessionId, boundary };
};

type ChatRunForRequestOptions = {
  owner: RunOwner;
  chat: ChatRunBinding;
  requestId: string;
};

export type ChatRunForRequest = {
  readonly runId: string;
  readonly harness: AgentHarness;
  readonly state: DesktopRunnerRunState;
  readonly outcome: (typeof runs.$inferSelect)["outcome"];
  /** Where the chat turn stopped reading the run. */
  readonly chatReadSeq: number;
  /** The stored message that asked: an approval request or a question's pause. */
  readonly askedBy: DesktopRunnerEventType;
  /** That message as the desktop sent it. */
  readonly request: unknown;
  /** Its harness last reported `partial_answers`. */
  readonly takesPartialAnswers: boolean;
};

/**
 * The run of the chat turn that asked request `requestId` (an approval or a
 * blocking question), or `null` when no run of this turn, thread and member
 * did.
 */
export const readChatRunForRequest = async (
  db: Pick<DesktopRunnerDb, "select">,
  { owner, chat, requestId }: ChatRunForRequestOptions,
): Promise<ChatRunForRequest | null> => {
  const row = (
    await db
      .select({
        runId: runs.runId,
        harness: runs.harness,
        state: runs.state,
        outcome: runs.outcome,
        chatReadSeq: runs.chatReadSeq,
        askedBy: desktopRunnerEvents.type,
        request: desktopRunnerEvents.message,
        harnesses: runner.harnesses,
      })
      .from(runs)
      .innerJoin(
        desktopRunnerEvents,
        and(
          eq(desktopRunnerEvents.runId, runs.runId),
          eq(desktopRunnerEvents.requestId, requestId),
        ),
      )
      .leftJoin(
        runner,
        and(
          eq(runner.userId, runs.userId),
          eq(runner.organizationId, runs.organizationId),
          eq(runner.desktopId, runs.desktopId),
          eq(runner.deviceJkt, runs.deviceJkt),
        ),
      )
      .where(
        and(
          eq(runs.chatThreadId, chat.threadId),
          eq(runs.chatTurnId, chat.turnId),
          eq(runs.userId, owner.userId),
          eq(runs.organizationId, owner.organizationId),
        ),
      )
      .limit(1)
  ).at(0);
  if (row === undefined) {
    return null;
  }
  const { harnesses, ...run } = row;
  const report =
    harnesses === null
      ? undefined
      : storedHarnessReports(harnesses).find(({ id }) => id === run.harness);
  return {
    ...run,
    takesPartialAnswers:
      report?.state === DESKTOP_RUNNER_HARNESS_STATE.ready &&
      report.capabilities.includes("partial_answers"),
  };
};

/**
 * How run `runId` reported request `requestId` closed
 * (`DESKTOP_RUNNER_REQUEST_EVENT`), or `null` while it reported nothing:
 * the request is open as far as the run said. The run is read only for its
 * owner, as the request was.
 */
export const readRunRequestClosure = async (
  db: Pick<DesktopRunnerDb, "select">,
  {
    owner,
    runId,
    requestId,
  }: { owner: RunOwner; runId: string; requestId: string },
): Promise<DesktopRunnerRequestEvent | null> => {
  const [closure] = await db
    .select({ message: desktopRunnerEvents.message })
    .from(desktopRunnerEvents)
    .innerJoin(runs, eq(runs.runId, desktopRunnerEvents.runId))
    .where(
      and(
        eq(desktopRunnerEvents.runId, runId),
        eq(runs.userId, owner.userId),
        eq(runs.organizationId, owner.organizationId),
        eq(desktopRunnerEvents.type, DESKTOP_RUNNER_DESKTOP_MESSAGE.runEvent),
        sql`${desktopRunnerEvents.message} -> 'chunk' ->> 'name' = ${DESKTOP_RUNNER_REQUEST_EVENT}`,
        sql`${desktopRunnerEvents.message} -> 'chunk' -> 'value' ->> 'requestId' = ${requestId}`,
      ),
    )
    .orderBy(asc(desktopRunnerEvents.seq))
    .limit(1);
  if (closure === undefined) {
    return null;
  }
  const parsed = v.safeParse(
    v.object({
      chunk: v.object({ value: desktopRunnerRequestEventSchema }),
    }),
    closure.message,
  );
  return parsed.success ? parsed.output.chunk.value : null;
};

/**
 * The command that answers request `requestId` of run `runId`, as the queue
 * stores it: an approval's decision or a question's answers, keyed by the
 * request. `null` while none is queued.
 */
export const readRunRequestAnswer = async (
  db: Pick<DesktopRunnerDb, "select">,
  {
    owner,
    runId,
    requestId,
  }: { owner: RunOwner; runId: string; requestId: string },
): Promise<{ payload: unknown } | null> => {
  const [answer] = await db
    .select({ payload: desktopRunnerCommands.payload })
    .from(desktopRunnerCommands)
    .innerJoin(runs, eq(runs.runId, desktopRunnerCommands.runId))
    .where(
      and(
        eq(desktopRunnerCommands.runId, runId),
        eq(runs.userId, owner.userId),
        eq(runs.organizationId, owner.organizationId),
        inArray(desktopRunnerCommands.kind, [
          DESKTOP_RUNNER_SERVER_MESSAGE.runApproval,
          DESKTOP_RUNNER_SERVER_MESSAGE.runAnswer,
        ]),
        eq(desktopRunnerCommands.commandKey, requestId),
      ),
    )
    .limit(1);
  return answer ?? null;
};

export type ChatTurnRunOptions = { owner: RunOwner; chat: ChatRunBinding };

/** The run a handed-over chat turn reads on, and where its last reader stopped. */
export type HandedOverChatRun = {
  readonly runId: string;
  readonly harness: AgentHarness;
  /** Where the released reader stopped; the adopter reads on after it. */
  readonly chatReadSeq: number;
};

/**
 * The run of chat turn `chat.turnId`, in whatever state the gateway holds it:
 * a run that finished or was lost while nobody read it still has its last
 * messages to read. `null` when the turn has no run for this member.
 */
export const readHandedOverChatRun = async (
  db: Pick<DesktopRunnerDb, "select">,
  { owner, chat }: ChatTurnRunOptions,
): Promise<HandedOverChatRun | null> =>
  (
    await db
      .select({
        runId: runs.runId,
        harness: runs.harness,
        chatReadSeq: runs.chatReadSeq,
      })
      .from(runs)
      .where(
        and(
          eq(runs.chatThreadId, chat.threadId),
          eq(runs.chatTurnId, chat.turnId),
          eq(runs.userId, owner.userId),
          eq(runs.organizationId, owner.organizationId),
        ),
      )
      // A turn starts one run; a paused one is answered on the same run.
      .limit(1)
  ).at(0) ?? null;

/** A chat turn's run that is still going, and whether it can be steered. */
export type SteerableChatRun = {
  readonly runId: string;
  /** The run's harness, on its computer, reports `steer`. */
  readonly steerable: boolean;
};

/**
 * The open run of chat turn `chat.turnId`, with what its harness on the
 * computer running it last reported; `null` when the turn has no run still
 * going for this member.
 */
export const readSteerableChatRun = async (
  db: Pick<DesktopRunnerDb, "select">,
  { owner, chat }: ChatTurnRunOptions,
): Promise<SteerableChatRun | null> => {
  const row = (
    await db
      .select({
        runId: runs.runId,
        harness: runs.harness,
        harnesses: runner.harnesses,
      })
      .from(runs)
      .innerJoin(
        runner,
        and(
          eq(runner.userId, runs.userId),
          eq(runner.organizationId, runs.organizationId),
          eq(runner.desktopId, runs.desktopId),
          eq(runner.deviceJkt, runs.deviceJkt),
        ),
      )
      .where(
        and(
          eq(runs.chatThreadId, chat.threadId),
          eq(runs.chatTurnId, chat.turnId),
          eq(runs.userId, owner.userId),
          eq(runs.organizationId, owner.organizationId),
          inArray(runs.state, DESKTOP_RUNNER_OPEN_RUN_STATES),
        ),
      )
      // A turn starts one run; a paused one is answered on the same run.
      .limit(1)
  ).at(0);
  if (row === undefined) {
    return null;
  }
  const report = storedHarnessReports(row.harnesses).find(
    ({ id }) => id === row.harness,
  );
  return {
    runId: row.runId,
    steerable:
      report?.state === DESKTOP_RUNNER_HARNESS_STATE.ready &&
      report.capabilities.includes("steer"),
  };
};

type RunInputOptions = { owner: RunOwner; runId: string; inputId: string };

/**
 * The text the owner's `run.input` `inputId` handed run `runId`, as the API
 * queued it; `null` when no such input was queued for that run.
 */
export const readRunInputText = async (
  db: Pick<DesktopRunnerDb, "select">,
  { owner, runId, inputId }: RunInputOptions,
): Promise<string | null> => {
  const row = (
    await db
      .select({ payload: desktopRunnerCommands.payload })
      .from(desktopRunnerCommands)
      .innerJoin(runs, eq(runs.runId, desktopRunnerCommands.runId))
      .where(
        and(
          eq(desktopRunnerCommands.runId, runId),
          eq(desktopRunnerCommands.kind, "run.input"),
          eq(desktopRunnerCommands.commandKey, inputId),
          eq(runs.userId, owner.userId),
          eq(runs.organizationId, owner.organizationId),
        ),
      )
      .limit(1)
  ).at(0);
  if (row === undefined) {
    return null;
  }
  const parsed = v.safeParse(desktopRunnerServerMessageSchema, row.payload);
  return parsed.success &&
    parsed.output.type === DESKTOP_RUNNER_SERVER_MESSAGE.runInput
    ? parsed.output.message.content
    : panic("A stored run.input no longer validates");
};

type ChatReadSeqOptions = { owner: RunOwner; runId: string; seq: number };

/**
 * Record how far a chat turn read the run. The position only moves forward,
 * so a slower writer never rewinds a turn that read further.
 */
export const recordChatReadSeq = async (
  db: Pick<DesktopRunnerDb, "update">,
  { owner, runId, seq }: ChatReadSeqOptions,
): Promise<void> => {
  // audit: skip - read position bookkeeping; the chat turn audits the work
  await db
    .update(runs)
    .set({ chatReadSeq: seq })
    .where(
      and(
        eq(runs.runId, runId),
        eq(runs.userId, owner.userId),
        eq(runs.organizationId, owner.organizationId),
        lt(runs.chatReadSeq, seq),
      ),
    );
};
