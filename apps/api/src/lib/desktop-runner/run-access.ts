import {
  and,
  asc,
  eq,
  exists,
  inArray,
  isNull,
  not,
  type SQL,
  sql,
} from "drizzle-orm";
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
import { readLeading } from "@/api/lib/db/read-bounded";
import type {
  DesktopRunnerDoorbell,
  DesktopRunnerRunBell,
} from "@/api/lib/desktop-runner/doorbell";
import { runReachesItsMattersSql } from "@/api/lib/desktop-runner/run-matters";
import {
  DESKTOP_RUNNER_OPEN_RUN_STATES,
  type DesktopRunnerAccessLoss,
} from "@/api/lib/desktop-runner/states";
import {
  type DesktopRunnerDb,
  endRunnersAccess,
  endRunsWithoutMatters,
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
 * organization, has agents on their computer turned on, the computer's
 * credential is live, and the member reaches every matter the run holds
 * (`run-matters.ts`). A socket checks the first three when it opens and on
 * every heartbeat, and the last whenever it sends a run's start or a token,
 * but the agent works on without a socket, and a computer that is away has
 * none. So the API ends the runs themselves here: every sweep finds the open
 * runs whose access ended, however it ended, and an act that ends it (the
 * member's switch, unlinking the computer, a matter taken from the member)
 * asks for it at once, after its own transaction committed
 * (`access-ended.ts`).
 *
 * A lost matter ends the runs that hold it rather than narrowing them: what
 * the agent was given of the matter is on the computer already. The member's
 * other runs go on.
 */

const runner = desktopRunners;
const runs = desktopRunnerRuns;

const FEATURE_IDS = [
  ...featurePrerequisiteClosure(FEATURE_REGISTRY, DESKTOP_RUNNER_FEATURE_ID),
];

/** The open runs of the computer a query reads, those matching `only`. */
const openRunsOfComputer = (only?: SQL) =>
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
        only,
      ),
    );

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
      /** Whether one of its open runs holds a matter its member lost. */
      holdsLostMatter: sql<boolean>`${exists(
        openRunsOfComputer(not(runReachesItsMattersSql())),
      )}`,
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
        exists(openRunsOfComputer()),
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
    if (computer.holdsLostMatter || accessLossOf(computer, now) !== null) {
      const { organizationId, userId } = computer;
      owners.set(`${organizationId}:${userId}`, { organizationId, userId });
    }
  }
  return {
    owners: [...owners.values()],
    next: computers.length < limit ? null : (computers.at(-1) ?? null),
  };
};

/** Members whose runs one change ends at once; the sweep ends any others. */
const OWNERS_PER_CHANGE = 100;

/**
 * The members of one organization with an open run that holds a matter they no
 * longer reach, for a change that takes a matter from several members. It
 * reads through the organization's member list, the way in to the runs' index.
 */
export const readOwnersWithoutMatters = async (
  db: Pick<DesktopRunnerDb, "select">,
  { organizationId }: Pick<RunOwner, "organizationId">,
): Promise<RunOwner[]> =>
  (
    await readLeading(
      db
        .select({ userId: runs.userId })
        .from(member)
        .innerJoin(
          runs,
          and(
            eq(runs.userId, member.userId),
            eq(runs.organizationId, member.organizationId),
          ),
        )
        .where(
          and(
            eq(member.organizationId, organizationId),
            inArray(runs.state, DESKTOP_RUNNER_OPEN_RUN_STATES),
            not(runReachesItsMattersSql()),
          ),
        )
        .groupBy(runs.userId),
      OWNERS_PER_CHANGE,
    )
  ).map((row) => ({
    organizationId,
    userId: brandPersistedUserId(row.userId),
  }));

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
    // Last, so a run whose computer lost its access reads why.
    const withoutMatters = await endRunsWithoutMatters(tx, { owner, now });
    return [turnedOff, removed, unlinked, withoutMatters];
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
