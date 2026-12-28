import {
  and,
  asc,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  notExists,
  sql,
} from "drizzle-orm";
import * as v from "valibot";

import type { AgentHarness } from "@stll/api-contract/agent-harness";
import { spelledOutValue } from "@stll/api-contract/chat-local-run-shown-text";
import {
  CHAT_LOCAL_RUN_STELLA_WRITES,
  CHAT_LOCAL_RUN_STELLA_WRITES_BY_HARNESS,
  isChatLocalRunHarness,
} from "@stll/api-contract/chat-run-target";
import type { ChatLocalRunStellaWrites } from "@stll/api-contract/chat-run-target";
import {
  DESKTOP_RUNNER_APPROVAL_MODES,
  DESKTOP_RUNNER_SERVER_MESSAGE,
} from "@stll/api-contract/desktop-runner";

import {
  chatTurns,
  desktopRunnerCommands,
  desktopRunnerRuns,
  desktopRunnerToolGrants,
} from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { withSkipLockedBatch } from "@/api/lib/db/aggregate-lock";
import { askedArgumentsHash } from "@/api/lib/desktop-runner/asked-calls";
import { DESKTOP_RUNNER_OPEN_RUN_STATES } from "@/api/lib/desktop-runner/states";
import type { DesktopRunnerDb, RunOwner } from "@/api/lib/desktop-runner/store";
import { brandPersistedWorkspaceId } from "@/api/lib/safe-id-boundaries";

/**
 * The member's approval of one stella call of a run on their computer, as the
 * server checks it. The turn records the call its approval card shows, the
 * member's answer makes that record a grant, and stella's MCP server uses the
 * grant up for one call of the same run, tool and arguments.
 *
 * It holds against an agent that calls the MCP server itself with its run's
 * token, past the harness that asks the member. It does not hold against code
 * that runs as the member on that computer: it can answer the card as them.
 */

const grants = desktopRunnerToolGrants;
const runs = desktopRunnerRuns;
const commands = desktopRunnerCommands;

/** A call as its card shows it: the tool's own name, its arguments spelled out. */
export type ShownCall = {
  toolName: string;
  shownArguments: unknown;
};

type RecordAskedCallOptions = {
  organizationId: SafeId<"organization">;
  runId: string;
  requestId: string;
  call: ShownCall;
  /**
   * The hash of the arguments as the computer sent them, taken before they
   * were masked (`askedHashesOf`). Without one the shown arguments stand for
   * themselves, so a call they show masked is not approved by them.
   */
  askedHash: string | null;
};

/**
 * Record the call a card is about to show. A request asked again with another
 * call can no longer be granted, since the member may have read either.
 */
export const recordAskedCall = async (
  db: Pick<DesktopRunnerDb, "insert">,
  { organizationId, runId, requestId, call, askedHash }: RecordAskedCallOptions,
): Promise<void> => {
  const { toolName } = call;
  const argumentsHash =
    askedHash ??
    (await askedArgumentsHash(organizationId, call.shownArguments));
  // audit: skip - run bookkeeping; the MCP server audits the member's call
  await db
    .insert(grants)
    .values({ runId, requestId, toolName, argumentsHash })
    .onConflictDoUpdate({
      target: [grants.runId, grants.requestId],
      set: { usedAt: sql`now()` },
      setWhere: sql`${grants.usedAt} IS NULL AND (${grants.toolName}, ${grants.argumentsHash}) <> (${toolName}, ${argumentsHash})`,
    });
};

/** The member approved request `requestId`: its call may run once. */
export const approveToolGrant = async (
  db: Pick<DesktopRunnerDb, "update">,
  { runId, requestId }: { runId: string; requestId: string },
): Promise<void> => {
  // audit: skip - run bookkeeping; the MCP server audits the member's call
  await db
    .update(grants)
    .set({ approvedAt: sql`now()` })
    .where(and(eq(grants.runId, runId), eq(grants.requestId, requestId)));
};

const startedPolicySchema = v.object({
  policy: v.object({ approvals: v.picklist(DESKTOP_RUNNER_APPROVAL_MODES) }),
});

type AdmitRunCallOptions = {
  owner: RunOwner;
  runId: string;
  toolName: string;
  /** The arguments as the MCP server received them. */
  args: Record<string, unknown>;
};

/** The run a call its member decides on was let through for. */
export type AdmittedRunCall = {
  /** The matters the run's token reaches. */
  workspaceIds: readonly SafeId<"workspace">[];
  /** The member's message the run answers; `null` once its turn is gone. */
  sourceMessageId: SafeId<"chatMessage"> | null;
};

/**
 * Whether the run may make a call its member decides on: `approved` used up
 * their approval of exactly this call, given to `requestId`; `unasked` is a
 * run whose level asks for none. Refused when there is neither
 * (`not_approved`), and when no chat run of the member is going, or it was
 * told to stop (`run_unavailable`).
 */
export type RunCallAdmission =
  | { type: "approved"; requestId: string; run: AdmittedRunCall }
  | { type: "unasked"; run: AdmittedRunCall }
  | { type: "not_approved" | "run_unavailable" };

/**
 * How the run's level treats a write. A start that does not read, or of a
 * harness no chat runs on, asks.
 */
const stellaWritesOf = (run: {
  harness: AgentHarness;
  start: unknown;
}): ChatLocalRunStellaWrites => {
  const started = v.safeParse(startedPolicySchema, run.start);
  return started.success && isChatLocalRunHarness(run.harness)
    ? CHAT_LOCAL_RUN_STELLA_WRITES_BY_HARNESS[run.harness][
        started.output.policy.approvals
      ]
    : CHAT_LOCAL_RUN_STELLA_WRITES.asks;
};

/**
 * The member's chat run that is going and was not told to stop: a run told to
 * stop stays open until its computer reports the end.
 */
export const goingChatRun = (
  db: Pick<DesktopRunnerDb, "select">,
  { owner, runId }: { owner: RunOwner; runId: string },
) =>
  and(
    eq(runs.runId, runId),
    eq(runs.userId, owner.userId),
    eq(runs.organizationId, owner.organizationId),
    isNotNull(runs.chatThreadId),
    inArray(runs.state, DESKTOP_RUNNER_OPEN_RUN_STATES),
    notExists(
      db
        .select({ id: commands.id })
        .from(commands)
        .where(
          and(
            eq(commands.runId, runs.runId),
            inArray(commands.kind, [
              DESKTOP_RUNNER_SERVER_MESSAGE.runInterrupt,
              DESKTOP_RUNNER_SERVER_MESSAGE.runCancel,
            ]),
          ),
        ),
    ),
  );

export const admitRunCall = async (
  db: Pick<DesktopRunnerDb, "select" | "transaction">,
  { owner, runId, toolName, args }: AdmitRunCallOptions,
): Promise<RunCallAdmission> => {
  const going = goingChatRun(db, { owner, runId });
  const argumentsHash = await askedArgumentsHash(
    owner.organizationId,
    spelledOutValue(args),
  );
  const free = and(
    eq(grants.runId, runId),
    eq(grants.toolName, toolName),
    eq(grants.argumentsHash, argumentsHash),
    isNotNull(grants.approvedAt),
    isNull(grants.usedAt),
  );
  const run = (
    await db
      .select({
        harness: runs.harness,
        start: commands.payload,
        workspaceIds: runs.workspaceIds,
        sourceMessageId: chatTurns.userMessageId,
      })
      .from(runs)
      .leftJoin(chatTurns, eq(chatTurns.id, runs.chatTurnId))
      .innerJoin(
        commands,
        and(
          eq(commands.runId, runs.runId),
          eq(commands.kind, DESKTOP_RUNNER_SERVER_MESSAGE.runStart),
        ),
      )
      .where(going)
      .limit(1)
  ).at(0);
  if (run === undefined) {
    return { type: "run_unavailable" };
  }
  const admitted: AdmittedRunCall = {
    workspaceIds: run.workspaceIds.map(brandPersistedWorkspaceId),
    sourceMessageId: run.sourceMessageId,
  };
  if (stellaWritesOf(run) === CHAT_LOCAL_RUN_STELLA_WRITES.unasked) {
    return { type: "unasked", run: admitted };
  }
  const stillGoing = db.select({ runId: runs.runId }).from(runs).where(going);
  // Calls made at the same moment each take a grant of their own: one that
  // another call is using up is passed over, not waited for.
  const usedId = await withSkipLockedBatch({
    database: db,
    limit: 1,
    select: (tx) =>
      tx
        .select({ requestId: grants.requestId })
        .from(grants)
        .where(free)
        .orderBy(asc(grants.approvedAt), asc(grants.requestId))
        .limit(1)
        .$dynamic(),
    run: async (tx, [oldest]) => {
      if (oldest === undefined) {
        return null;
      }
      // audit: skip - run bookkeeping; the MCP server audits the member's call
      const [used] = await tx
        .update(grants)
        .set({ usedAt: sql`now()` })
        .where(
          and(
            eq(grants.runId, runId),
            eq(grants.requestId, oldest.requestId),
            exists(stillGoing),
          ),
        )
        .returning({ requestId: grants.requestId });
      return used?.requestId ?? null;
    },
  });
  if (usedId !== null) {
    return { type: "approved", requestId: usedId, run: admitted };
  }
  // No grant was free, or the run was told to stop since it was read.
  return (await stillGoing).length > 0
    ? { type: "not_approved" }
    : { type: "run_unavailable" };
};
