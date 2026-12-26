import { Result, TaggedError } from "better-result";
import * as v from "valibot";

import {
  DESKTOP_RUNNER_CLOSE,
  DESKTOP_RUNNER_DESKTOP_ID_HEADER,
  DESKTOP_RUNNER_LIMITS,
  DESKTOP_RUNNER_TIMING,
  type DesktopRunnerLimits,
  type DesktopRunnerTiming,
} from "@stll/api-contract/desktop-runner";

import type { HttpServer } from "@/api/http/context";
import { retryAfterHeaderValue } from "@/api/http/retry-after";
import { pruneAIExecutionRecords } from "@/api/lib/ai-execution/execution-records";
import { detached } from "@/api/lib/analytics/capture";
import type { SafeId } from "@/api/lib/branded-types";
import type { authorizeDesktopAccount } from "@/api/lib/business-registries/desktop/auth";
import type { DesktopKeyLiveness } from "@/api/lib/business-registries/desktop/liveness";
import { signAttachmentLink } from "@/api/lib/desktop-runner/attachment-links";
import type {
  DesktopRunnerDoorbell,
  DesktopRunnerRunBell,
} from "@/api/lib/desktop-runner/doorbell";
import type { RunnerFeatureAccess } from "@/api/lib/desktop-runner/feature-access";
import { readSessionsWithQueuedFolderRestores } from "@/api/lib/desktop-runner/folder-restores";
import {
  endRunsWithoutAccess,
  readOwnersWithoutRunAccess,
} from "@/api/lib/desktop-runner/run-access";
import {
  createRunnerSession,
  type FolderDiffAnswer,
  type FolderDiffRequest,
  type MintRunToken,
  type RunnerSession,
  type RunnerTimers,
  type SignAttachmentLink,
  SYSTEM_TIMERS,
} from "@/api/lib/desktop-runner/session";
import {
  cancelRunsNoOneReads,
  type DesktopRunnerDb,
  expireAbandonedRuns,
  expireRunLeases,
  pruneEndedRuns,
  readNewestQueuedCommands,
  type RunnerBinding,
  type RunnerIdentity,
} from "@/api/lib/desktop-runner/store";
import type { HandlerError } from "@/api/lib/errors/tagged-errors";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { observedResponse } from "@/api/lib/observability/server-error-answer";

const LEASE_SWEEP_SINK = failureSink({
  event: "desktop_runner.lease_sweep_failed",
  expected: [],
});

const UPGRADE_REFUSED_SINK = failureSink({
  event: "desktop_runner.upgrade_refused",
  expected: [],
});

/** This task takes no runner socket: it has none to serve, or it is draining. */
class DesktopRunnerUnavailable extends TaggedError("DesktopRunnerUnavailable")<{
  message: string;
}> {}

/**
 * The one 503 a runner upgrade answers when this task cannot take the socket;
 * its reason is observed as the cause of the answer.
 */
export const desktopRunnerUnavailable = ({
  reason,
  body,
  headers,
}: {
  reason: string;
  body: string;
  headers?: Record<string, string> | undefined;
}): Response =>
  observedResponse(
    {
      sink: UPGRADE_REFUSED_SINK,
      cause: new DesktopRunnerUnavailable({ message: reason }),
    },
    body,
    { status: 503, ...(headers === undefined ? {} : { headers }) },
  );

/** Who an authenticated upgrade request belongs to. */
type DesktopRunnerCaller = {
  readonly userId: SafeId<"user">;
  readonly organizationId: SafeId<"organization">;
  /** Thumbprint of the device key whose single-use proof signed the request. */
  readonly deviceJkt: string;
  /** The desktop credential that authorized it. */
  readonly keyId: string;
};

export type AuthorizeDesktopRunner = (
  request: Request,
) => Promise<Result<DesktopRunnerCaller, HandlerError<401 | 403 | 429 | 503>>>;

/**
 * Runner authorization from desktop account authorization: the account's
 * token, a live membership, and a single-use proof signed by the device key
 * bound to the token. That key's thumbprint binds the socket.
 */
export const authorizeRunnerWith =
  (authorizeAccount: typeof authorizeDesktopAccount): AuthorizeDesktopRunner =>
  async (request) =>
    (await authorizeAccount(request)).map((authorized) => ({
      userId: authorized.userId,
      organizationId: authorized.organizationId,
      deviceJkt: authorized.consumedProof.proof.thumbprint,
      keyId: authorized.keyId,
    }));

export type DesktopRunnerGatewayOptions = {
  db: DesktopRunnerDb;
  doorbell: DesktopRunnerDoorbell;
  /** Wakes readers of a run once its messages are stored; none by default. */
  runBell?: DesktopRunnerRunBell;
  /**
   * Tells an account its chats' background work on a computer changed, so
   * an open chat reads it again; nobody by default.
   */
  announceBackgroundTasks?: (owner: RunnerBinding) => void;
  /**
   * Tells an account a computer of theirs reported about its harnesses (after
   * `welcome` with harnesses, or on `harness.status`), so messages waiting on
   * that member can be tried; nobody by default.
   */
  announceComputerReady?: (owner: RunnerBinding) => void;
  /** This API task, the address other tasks ring. */
  instanceId: string;
  authorize: AuthorizeDesktopRunner;
  mintRunToken: MintRunToken;
  signAttachmentLink?: SignAttachmentLink;
  now?: () => Date;
  random?: () => number;
  timing?: Partial<DesktopRunnerTiming>;
  limits?: Partial<DesktopRunnerLimits>;
  /** Re-checked on every heartbeat. */
  isKeyLive: DesktopKeyLiveness;
  /** Checked on upgrade and every heartbeat. */
  isRunnerEnabled: RunnerFeatureAccess;
  /** The clock sockets schedule with; the system's by default. */
  timers?: RunnerTimers;
};

/** Leases expired per sweep, so one sweep stays one short transaction. */
const EXPIRY_BATCH = 100;
/** Sockets a sweep reads, at most; the next sweep continues after them. */
const SWEEP_DELIVERY_BATCH = 500;
/** How long a draining task asks a refused desktop to wait before retrying. */
const DRAINING_RETRY_AFTER_S = 5;

const desktopIdSchema = v.pipe(v.string(), v.uuid());

/**
 * The answer to an upgrade whose credential did not authorize. An
 * unavailable credential store answers 503, so the cause is observed.
 */
const callerRefusal = (
  error: HandlerError<401 | 403 | 429 | 503>,
): Response => {
  const retryAfter = retryAfterHeaderValue(error.retryAfterMs);
  return observedResponse(
    { sink: UPGRADE_REFUSED_SINK, cause: error },
    JSON.stringify(
      error.code === undefined
        ? { message: error.message }
        : { message: error.message, code: error.code },
    ),
    {
      status: error.status,
      headers: {
        "content-type": "application/json;charset=utf-8",
        ...(retryAfter === undefined ? {} : { "Retry-After": retryAfter }),
      },
    },
  );
};

const refusal = (status: number, message: string, code?: string) =>
  Response.json(code === undefined ? { message } : { message, code }, {
    status,
  });

/**
 * A chat run lives only while its chat turn holds it, and a completion only
 * while its caller may still wait for the answer. However the turn ended, on
 * whichever task, the run it left going is cancelled here; the cancel reaches
 * a computer that is away when it reconnects.
 */
const cancelUnreadRuns = async ({
  db,
  doorbell,
  limits,
  now,
}: {
  db: DesktopRunnerDb;
  doorbell: DesktopRunnerDoorbell;
  limits: DesktopRunnerLimits;
  now: Date;
}) => {
  const cancelled = await Result.tryPromise(
    async () =>
      await cancelRunsNoOneReads(db, {
        now,
        completionRunMs: limits.completionRunMs,
        limit: EXPIRY_BATCH,
      }),
  );
  if (cancelled.isErr()) {
    // The next sweep finds them again.
    observeFailure(cancelled.error, { sink: LEASE_SWEEP_SINK });
    return;
  }
  for (const holder of cancelled.value) {
    doorbell.ring(holder);
  }
};

/**
 * Ends the runs whose access ended (`run-access.ts`), a page of computers per
 * round. The next round goes on where the one before stopped.
 */
const createAccessRounds = ({
  db,
  doorbell,
  runBell,
}: Pick<DesktopRunnerGatewayOptions, "db" | "doorbell" | "runBell">) => {
  let after: RunnerIdentity | null = null;
  return async (now: Date) => {
    const page = await Result.tryPromise(
      async () =>
        await readOwnersWithoutRunAccess(db, {
          after,
          limit: EXPIRY_BATCH,
          now,
        }),
    );
    if (page.isErr()) {
      // The next round reads the same page again.
      observeFailure(page.error, { sink: LEASE_SWEEP_SINK });
      return;
    }
    after = page.value.next;
    for (const owner of page.value.owners) {
      const ended = await Result.tryPromise(
        async () =>
          // db-await-in-loop: one short transaction per account under its own lock
          await endRunsWithoutAccess({ db, doorbell, runBell, owner, now }),
      );
      if (ended.isErr()) {
        // One account's failure holds up no other; a later round finds it again.
        observeFailure(ended.error, { sink: LEASE_SWEEP_SINK });
      }
    }
  };
};

/**
 * The runs the API ends on a sweep: those no computer picked up in time or
 * whose computer stayed away, those whose leases lapsed, those past retention,
 * those whose chat turn ended without them, and completions open too long.
 */
const endRuns = async ({
  db,
  doorbell,
  limits,
  now,
}: {
  db: DesktopRunnerDb;
  doorbell: DesktopRunnerDoorbell;
  limits: DesktopRunnerLimits;
  now: Date;
}) => {
  // Abandoned runs end first: a lapsed lease moves a run to waiting and
  // restarts the clock the abandon window reads.
  const abandoned = await Result.tryPromise(
    async () =>
      await expireAbandonedRuns(db, {
        now,
        abandonedMs: limits.abandonedRunMs,
        unacceptedMs: limits.unacceptedRunMs,
        completionAcceptMs: limits.completionAcceptMs,
        completionRunMs: limits.completionRunMs,
        limit: EXPIRY_BATCH,
      }),
  );
  if (abandoned.isErr()) {
    observeFailure(abandoned.error, { sink: LEASE_SWEEP_SINK });
  }
  const expired = await Result.tryPromise(
    async () => await expireRunLeases(db, { now, limit: EXPIRY_BATCH }),
  );
  if (expired.isErr()) {
    // The next sweep expires them; a late expiry only delays the state.
    observeFailure(expired.error, { sink: LEASE_SWEEP_SINK });
  }
  const pruned = await Result.tryPromise(
    async () =>
      await pruneEndedRuns(db, {
        now,
        retentionMs: limits.endedRunRetentionMs,
        completionRetentionMs: limits.completionRetentionMs,
        limit: EXPIRY_BATCH,
      }),
  );
  if (pruned.isErr()) {
    // Retention catches up on the next sweep.
    observeFailure(pruned.error, { sink: LEASE_SWEEP_SINK });
  }
  // Where owned AI results ran is kept for its window, then swept here with
  // the runner's own bookkeeping.
  const executions = await Result.tryPromise(
    async () => await pruneAIExecutionRecords(db, { now, limit: EXPIRY_BATCH }),
  );
  if (executions.isErr()) {
    observeFailure(executions.error, { sink: LEASE_SWEEP_SINK });
  }
  await cancelUnreadRuns({ db, doorbell, limits, now });
};

export type DesktopRunnerGateway = {
  /**
   * Authenticate an upgrade request and open its socket. Answers a refusal,
   * or `null` once Bun has taken the request over.
   */
  readonly upgrade: (
    request: Request,
    server: HttpServer,
  ) => Promise<Response | null>;
  /** Listen for this task's doorbell and start the periodic sweep. */
  readonly start: () => Promise<void>;
  /** Expire lapsed leases, then deliver every local socket's queue. */
  readonly sweep: () => Promise<void>;
  /** Refuse new sockets and ask every open one to reconnect elsewhere. */
  readonly drain: () => Promise<void>;
  readonly openSessions: () => number;
  /**
   * Ask a locally connected runner session for a count-only folder diff;
   * `null` when that session is not open on this task.
   */
  readonly requestFolderDiff: (
    sessionId: string,
    options: FolderDiffRequest,
  ) => Promise<FolderDiffAnswer | null>;
};

const buildSessionContext = (
  options: DesktopRunnerGatewayOptions,
  {
    limits,
    now,
    random,
    timing,
  }: {
    limits: DesktopRunnerLimits;
    now: () => Date;
    random: () => number;
    timing: DesktopRunnerTiming;
  },
) => ({
  db: options.db,
  instanceId: options.instanceId,
  timing,
  limits,
  timers: options.timers ?? SYSTEM_TIMERS,
  now,
  random,
  mintRunToken: options.mintRunToken,
  signAttachmentLink: options.signAttachmentLink ?? signAttachmentLink,
  isKeyLive: options.isKeyLive,
  isRunnerEnabled: options.isRunnerEnabled,
  endRunsWithoutAccess: async ({ organizationId, userId }: RunnerBinding) => {
    await endRunsWithoutAccess({
      db: options.db,
      doorbell: options.doorbell,
      runBell: options.runBell,
      owner: { organizationId, userId },
      now: now(),
    });
  },
  ringPrevious: options.doorbell.ring,
  ringRun: (runId: string) => {
    options.runBell?.ring(runId);
  },
  announceBackgroundTasks: (owner: RunnerBinding) => {
    options.announceBackgroundTasks?.(owner);
  },
  announceComputerReady: (owner: RunnerBinding) => {
    options.announceComputerReady?.(owner);
  },
});

/**
 * The API side of desktop runner sockets for one API task. Postgres holds every
 * queue; this task holds only the sockets it accepted. Another task reaches one
 * of them through the doorbell, and a sweep catches any ring that was lost.
 */
export const createDesktopRunnerGateway = (
  options: DesktopRunnerGatewayOptions,
): DesktopRunnerGateway => {
  const timing = { ...DESKTOP_RUNNER_TIMING, ...options.timing };
  const limits = { ...DESKTOP_RUNNER_LIMITS, ...options.limits };
  const now = options.now ?? (() => new Date());
  const random = options.random ?? Math.random;
  const sessions = new Map<string, RunnerSession>();
  /** Open sockets per account and organization on this task. */
  const openByAccount = new Map<string, number>();
  const accountOf = ({ userId, organizationId }: DesktopRunnerCaller) =>
    JSON.stringify([userId, organizationId]);
  const release = (account: string) => {
    const open = (openByAccount.get(account) ?? 1) - 1;
    if (open <= 0) {
      openByAccount.delete(account);
    } else {
      openByAccount.set(account, open);
    }
  };
  let draining = false;
  let sweepTimer: ReturnType<typeof setTimeout> | null = null;
  /** The last socket the previous sweep read; `null` starts from the first. */
  let sweepAfterSessionId: string | null = null;
  const endRunsOfEndedAccess = createAccessRounds(options);
  let stopListening: (() => Promise<void>) | null = null;
  const context = buildSessionContext(options, { limits, now, random, timing });

  const deliverTo = async (sessionId: string) => {
    await sessions.get(sessionId)?.deliver();
  };

  const sweep = async () => {
    // Before the lease and abandon windows, whose endings know no reason.
    await endRunsOfEndedAccess(now());
    await endRuns({ ...options, limits, now: now() });
    // Only sockets that have not sent their newest command, one after
    // another: a sweep catches lost rings, however old, without reading the
    // queue of every idle socket. Pages continue across sweeps, so every
    // socket is reached even when more than a page have commands.
    const queued = await Result.tryPromise(
      async () =>
        await readNewestQueuedCommands(options.db, {
          instanceId: options.instanceId,
          afterSessionId: sweepAfterSessionId,
          limit: SWEEP_DELIVERY_BATCH,
        }),
    );
    if (queued.isErr()) {
      observeFailure(queued.error, { sink: LEASE_SWEEP_SINK });
      return;
    }
    sweepAfterSessionId =
      queued.value.length < SWEEP_DELIVERY_BATCH
        ? null
        : (queued.value.at(-1)?.sessionId ?? null);
    // One socket after another, so deliveries never burst.
    for (const { sessionId, newestCommandId } of queued.value) {
      const session = sessions.get(sessionId);
      if (
        session !== undefined &&
        session.deliveredThrough() < newestCommandId
      ) {
        await session.deliver();
      }
    }
    // A queued restore waits only a short while, so its sockets are read
    // every sweep; few computers hold one at a time.
    const restoring = await Result.tryPromise(
      async () =>
        await readSessionsWithQueuedFolderRestores(options.db, {
          instanceId: options.instanceId,
          now: now(),
          limit: SWEEP_DELIVERY_BATCH,
        }),
    );
    if (restoring.isErr()) {
      observeFailure(restoring.error, { sink: LEASE_SWEEP_SINK });
      return;
    }
    for (const sessionId of restoring.value) {
      await deliverTo(sessionId);
    }
  };

  const scheduleSweep = () => {
    // Spread over a fraction of the interval, so tasks started together drift apart.
    const delay = timing.sweepIntervalMs * (0.75 + 0.5 * random());
    sweepTimer = setTimeout(() => {
      detached(
        async () =>
          await sweep().finally(() => {
            if (!draining) {
              scheduleSweep();
            }
          }),
        "desktop-runner.sweep",
      );
    }, delay);
  };

  const upgrade = async (
    request: Request,
    server: HttpServer,
  ): Promise<Response | null> => {
    if (draining) {
      return desktopRunnerUnavailable({
        reason: "The task is draining its runner sockets",
        body: "Reconnect to another server",
        headers: { "retry-after": String(DRAINING_RETRY_AFTER_S) },
      });
    }
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return refusal(426, "A runner connects over a WebSocket");
    }
    const desktopId = v.safeParse(
      desktopIdSchema,
      request.headers.get(DESKTOP_RUNNER_DESKTOP_ID_HEADER),
    );
    if (!desktopId.success) {
      return refusal(400, "The desktop installation id is missing");
    }
    const caller = await options.authorize(request);
    if (caller.isErr()) {
      return callerRefusal(caller.error);
    }
    if (!(await context.isRunnerEnabled(caller.value))) {
      return refusal(
        403,
        "Desktop runners are not enabled for this account",
        DESKTOP_RUNNER_CLOSE.featureDisabled.reason,
      );
    }
    // Each socket holds memory on this task, so one account holds only a few.
    const account = accountOf(caller.value);
    if ((openByAccount.get(account) ?? 0) >= limits.maxSocketsPerAccount) {
      return refusal(429, "Too many runner connections for this account");
    }
    const sessionId = Bun.randomUUIDv7();
    const session = createRunnerSession({
      context,
      binding: { ...caller.value, desktopId: desktopId.output },
      sessionId,
      onClosed: (closed) => {
        if (sessions.delete(closed)) {
          release(account);
        }
      },
    });
    sessions.set(sessionId, session);
    openByAccount.set(account, (openByAccount.get(account) ?? 0) + 1);
    if (
      !server.upgrade(request, { data: { session: session.socketSession } })
    ) {
      if (sessions.delete(sessionId)) {
        release(account);
      }
      return refusal(400, "The WebSocket upgrade failed");
    }
    return null;
  };

  return {
    upgrade,
    start: async () => {
      stopListening = await options.doorbell.listen(
        options.instanceId,
        (sessionId) => {
          detached(
            async () => await deliverTo(sessionId),
            "desktop-runner.ring",
          );
        },
      );
      scheduleSweep();
    },
    sweep,
    drain: async () => {
      draining = true;
      if (sweepTimer !== null) {
        clearTimeout(sweepTimer);
      }
      for (const session of sessions.values()) {
        session.drain(Math.floor(random() * timing.drainSpreadMs));
      }
      await stopListening?.();
      stopListening = null;
    },
    openSessions: () => sessions.size,
    requestFolderDiff: async (sessionId, request) => {
      const session = sessions.get(sessionId);
      return session === undefined
        ? null
        : await session.requestFolderDiff(request);
    },
  };
};
