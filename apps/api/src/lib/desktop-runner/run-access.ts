import { and, asc, eq, exists, inArray, isNull, sql } from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/pg-core";

import { DESKTOP_RUNNER_FEATURE_ID } from "@stll/api-contract/desktop-runner";

import { apikey, member, user } from "@/api/db/auth-schema";
import { desktopRunnerRuns, desktopRunners } from "@/api/db/schema";
import { enrolledFeatureIdsOf } from "@/api/lib/auth/feature-access/context";
import {
  DESKTOP_KEY_LIVENESS_COLUMNS,
  isDesktopKeyLive,
} from "@/api/lib/business-registries/desktop/liveness";
import {
  withAggregateLock,
  withAggregateTransaction,
} from "@/api/lib/db/aggregate-lock";
import type {
  DesktopRunnerDoorbell,
  DesktopRunnerRunBell,
} from "@/api/lib/desktop-runner/doorbell";
import {
  DESKTOP_RUNNER_OPEN_RUN_STATES,
  type DesktopRunnerAccessLoss,
} from "@/api/lib/desktop-runner/states";
import {
  type DesktopRunnerDb,
  endRunnersAccess,
  type RunnerIdentity,
  type RunOwner,
} from "@/api/lib/desktop-runner/store";
import { isFeatureEnabled } from "@/api/lib/feature-access/policy";
import { featurePrerequisiteClosure } from "@/api/lib/feature-access/prerequisites";
import { FEATURE_REGISTRY } from "@/api/lib/feature-access/registry";
import { buildFeatureAccessSnapshot } from "@/api/lib/feature-access/snapshot";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";

/**
 * A run works on a member's computer only while the member is in the
 * organization, has agents on their computer turned on, and the computer's
 * credential is live. A socket checks this when it opens and on every
 * heartbeat, but the agent works on without a socket, and a computer that is
 * away has none. So the API ends the runs themselves here: every sweep finds
 * the open runs whose access ended, however it ended, and an act that ends it
 * (the member's switch, unlinking the computer) asks for its account at once,
 * after its own transaction committed.
 */

const runner = desktopRunners;
const runs = desktopRunnerRuns;

const FEATURE_IDS = [
  ...featurePrerequisiteClosure(FEATURE_REGISTRY, DESKTOP_RUNNER_FEATURE_ID),
];

type ComputersWithOpenRunsOptions = {
  /** Only this account's computers; every account's by default. */
  owner?: RunOwner;
  after?: RunnerIdentity | null;
  limit: number;
};

/**
 * The computers that hold an open run, in key order, each with what decides
 * whether its runs may go on.
 */
const computersWithOpenRuns = async (
  db: Pick<DesktopRunnerDb, "select">,
  { owner, after = null, limit }: ComputersWithOpenRunsOptions,
) => {
  const rows = await db
    .select({
      userId: runner.userId,
      organizationId: runner.organizationId,
      desktopId: runner.desktopId,
      deviceJkt: runner.deviceJkt,
      /** Null once the account is no live member of the organization. */
      identity: {
        id: user.id,
        email: user.email,
        emailVerified: user.emailVerified,
      },
      enrolledFeatureIds: enrolledFeatureIdsOf({
        organizationId: runner.organizationId,
        userId: runner.userId,
        featureIds: FEATURE_IDS,
      }),
      key: DESKTOP_KEY_LIVENESS_COLUMNS,
    })
    .from(runner)
    .leftJoin(
      member,
      and(
        eq(member.organizationId, runner.organizationId),
        eq(member.userId, runner.userId),
      ),
    )
    .leftJoin(user, and(eq(user.id, member.userId), isNull(user.deletedAt)))
    .leftJoin(apikey, eq(apikey.id, runner.keyId))
    .where(
      and(
        owner === undefined
          ? undefined
          : and(
              eq(runner.userId, owner.userId),
              eq(runner.organizationId, owner.organizationId),
            ),
        after === null
          ? undefined
          : sql`(${runner.userId}, ${runner.organizationId}, ${runner.desktopId}, ${runner.deviceJkt}) > (${after.userId}, ${after.organizationId}, ${after.desktopId}::uuid, ${after.deviceJkt})`,
        exists(
          new QueryBuilder()
            .select({ one: sql`1` })
            .from(runs)
            .where(
              and(
                eq(runs.userId, runner.userId),
                eq(runs.organizationId, runner.organizationId),
                eq(runs.desktopId, runner.desktopId),
                eq(runs.deviceJkt, runner.deviceJkt),
                inArray(runs.state, DESKTOP_RUNNER_OPEN_RUN_STATES),
              ),
            ),
        ),
      ),
    )
    .orderBy(
      asc(runner.userId),
      asc(runner.organizationId),
      asc(runner.desktopId),
      asc(runner.deviceJkt),
    )
    .limit(limit);
  return rows.map((row) => ({
    ...row,
    userId: brandPersistedUserId(row.userId),
  }));
};

type ComputerAccess = Awaited<ReturnType<typeof computersWithOpenRuns>>[number];

/** Why a computer's runs may no longer go on; null while they may. */
const accessLossOf = (
  computer: ComputerAccess,
  now: Date,
): DesktopRunnerAccessLoss | null => {
  const { enrolledFeatureIds, identity, organizationId, userId } = computer;
  const snapshot = buildFeatureAccessSnapshot({
    organizationId,
    userId,
    identity,
    enrolments: enrolledFeatureIds.map((featureId) => ({
      featureId,
      organizationId,
      userId,
    })),
  });
  if (
    !isFeatureEnabled(snapshot, DESKTOP_RUNNER_FEATURE_ID, {
      organizationId,
      userId,
    })
  ) {
    return identity !== null &&
      FEATURE_IDS.some((id) => !enrolledFeatureIds.includes(id))
      ? "turned_off_by_member"
      : "access_removed";
  }
  return isDesktopKeyLive(computer, computer.key, now)
    ? null
    : "computer_unlinked";
};

type ReadOwnersOptions = {
  /** The last computer of the page before; null for the first page. */
  after: RunnerIdentity | null;
  limit: number;
  now: Date;
};

type OwnersWithoutRunAccess = {
  owners: RunOwner[];
  /** Where the next page starts; null once every computer was read. */
  next: RunnerIdentity | null;
};

/**
 * One page of the computers with open runs, and the accounts among them with
 * a run whose access ended.
 */
export const readOwnersWithoutRunAccess = async (
  db: Pick<DesktopRunnerDb, "select">,
  { after, limit, now }: ReadOwnersOptions,
): Promise<OwnersWithoutRunAccess> => {
  const computers = await computersWithOpenRuns(db, { after, limit });
  const owners = new Map<string, RunOwner>();
  for (const computer of computers) {
    if (accessLossOf(computer, now) !== null) {
      const { organizationId, userId } = computer;
      owners.set(`${organizationId}:${userId}`, { organizationId, userId });
    }
  }
  return {
    owners: [...owners.values()],
    next: computers.length < limit ? null : (computers.at(-1) ?? null),
  };
};

/** An account links few computers; each round ends the runs of these. */
const COMPUTERS_PER_ACCOUNT = 100;

type EndRunsWithoutAccessOptions = {
  db: DesktopRunnerDb;
  doorbell: DesktopRunnerDoorbell;
  runBell: DesktopRunnerRunBell | undefined;
  owner: RunOwner;
  now: Date;
};

/**
 * End the open runs of one account whose access ended, then wake whoever
 * reads them and tell the computers' sockets. An account that may still run
 * agents keeps its runs, so a caller need not know whether it may.
 *
 * It holds the account's capacity lock alone, which every start and every
 * socket's claim takes too: what one of them committed is read here, and one
 * that waits finds the runs ended. A start whose own check passed before the
 * access ended is found by the next sweep.
 */
export const endRunsWithoutAccess = async ({
  db,
  doorbell,
  runBell,
  owner,
  now,
}: EndRunsWithoutAccessOptions): Promise<void> => {
  const ended = await withAggregateTransaction(db, async (tx) => {
    await withAggregateLock({
      aggregate: "desktopRunnerCapacity",
      id: { organizationId: owner.organizationId, userId: owner.userId },
      tx,
    });
    const computers = await computersWithOpenRuns(tx, {
      owner,
      limit: COMPUTERS_PER_ACCOUNT,
    });
    const byLoss: Record<DesktopRunnerAccessLoss, RunnerIdentity[]> = {
      turned_off_by_member: [],
      access_removed: [],
      computer_unlinked: [],
    };
    for (const computer of computers) {
      const loss = accessLossOf(computer, now);
      if (loss !== null) {
        byLoss[loss].push(computer);
      }
    }
    const turnedOff = await endRunnersAccess(tx, {
      runners: byLoss.turned_off_by_member,
      loss: "turned_off_by_member",
      now,
    });
    const removed = await endRunnersAccess(tx, {
      runners: byLoss.access_removed,
      loss: "access_removed",
      now,
    });
    const unlinked = await endRunnersAccess(tx, {
      runners: byLoss.computer_unlinked,
      loss: "computer_unlinked",
      now,
    });
    return [turnedOff, removed, unlinked];
  });
  for (const { holders, runIds } of ended) {
    for (const runId of runIds) {
      runBell?.ring(runId);
    }
    for (const holder of holders) {
      doorbell.ring(holder);
    }
  }
};
