import { describe, expect, mock, test } from "bun:test";

import type { TimerActivityTimer } from "@stll/api-contract/timer-activity";

import type { TimestampCasToken } from "@/api/lib/db/timestamp-cas";
import type { ApnsActivityPush, ApnsOutcome } from "@/api/lib/push/apns-client";
import type { TimerActivityDevice } from "@/api/lib/push/timer-activity-devices";
import {
  scheduleTimerActivityUpdates,
  scheduleWorkspaceTimerActivityUpdates,
} from "@/api/lib/push/timer-activity-queue";
import type { TimerOwnerChange } from "@/api/lib/push/timer-activity-queue";
import { updateTimerActivities } from "@/api/lib/push/timer-activity-worker";
import type { TimerActivityDeps } from "@/api/lib/push/timer-activity-worker";
import {
  brandPersistedOrganizationId,
  brandPersistedUserId,
  brandPersistedWorkspaceId,
} from "@/api/lib/safe-id-boundaries";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

const queued: unknown[] = [];
let workspaceQueued = Promise.withResolvers<undefined>();

class RecordingQueue {
  async addBulk(jobs: readonly { data: unknown }[]) {
    queued.push(...jobs.map(({ data }) => data));
  }

  async add(_name: string, data: unknown) {
    queued.push(data);
    workspaceQueued.resolve(undefined);
  }
}

// The queue is built on its first job, so the recording one is in place by then.
const realBullmq = await import("bullmq");
void mock.module("bullmq", () => ({ ...realBullmq, Queue: RecordingQueue }));

const NOW = Date.parse("2026-11-04T10:00:00Z");
const JOB = { organizationId: "org-1", userId: "user-1" };

const device = (
  deviceId: string,
  overrides: Partial<TimerActivityDevice> = {},
): TimerActivityDevice => ({
  activityToken: `${deviceId}a`.padEnd(64, "a"),
  bundleId: "app.stll.mobile.preview",
  details: true,
  deviceId,
  environment: "production",
  link: "app.stll.preview://timers",
  locale: "en",
  seenToken: asTestRaw<TimestampCasToken>("2026-11-04 09:00:00+00"),
  startToken: `${deviceId}b`.padEnd(64, "b"),
  starting: false,
  actions: true,
  ...overrides,
});

const RUNNING: TimerActivityTimer = {
  accumulatedSeconds: 0,
  description: "Call",
  id: "t1",
  lastResumedAt: "2026-11-04T09:59:00Z",
  matterId: null,
  state: "running",
};

/** Fake storage and gateway that answer `outcome` and record what happened. */
const fakeDeps = ({
  devices,
  timers,
  matterNames = new Map(),
  workspaceOwners = [],
  outcome = () => ({ type: "delivered" }),
  claim = true,
}: {
  devices: TimerActivityDevice[];
  timers: TimerActivityTimer[];
  matterNames?: ReadonlyMap<string, string>;
  workspaceOwners?: readonly TimerOwnerChange[];
  outcome?: (push: ApnsActivityPush) => ApnsOutcome;
  claim?: boolean;
}) => {
  const log: string[] = [];
  const sentPushes: ApnsActivityPush[] = [];
  const deps: TimerActivityDeps = {
    listDevices: async () =>
      await Promise.resolve({ type: "complete", rows: devices }),
    readTimers: async () => await Promise.resolve({ timers, matterNames }),
    listWorkspaceTimerOwners: async () =>
      await Promise.resolve(workspaceOwners),
    claimStart: async (_, { deviceId }) => {
      log.push(`claim ${deviceId}`);
      return await Promise.resolve(claim);
    },
    releaseStart: async (_, { deviceId }) => {
      log.push(`release ${deviceId}`);
      await Promise.resolve();
    },
    forgetToken: async (_, { deviceId }, token) => {
      log.push(`forget ${token} ${deviceId}`);
      await Promise.resolve();
    },
    send: async (push) => {
      sentPushes.push(push);
      log.push(`send ${push.payload.aps.event} ${push.token.slice(0, 2)}`);
      return await Promise.resolve(outcome(push));
    },
    now: () => NOW,
  };
  return { deps, log, sentPushes };
};

describe("updating a person's Lock Screens", () => {
  test("updates every phone that shows the activity", async () => {
    const { deps, log } = fakeDeps({
      devices: [device("p1"), device("p2")],
      timers: [RUNNING],
    });
    expect(await updateTimerActivities(JOB, deps)).toEqual({
      status: "sent",
      sent: 2,
      retryable: 0,
      rejected: [],
    });
    expect(log.toSorted()).toEqual(["send update p1", "send update p2"]);
  });

  test("ends the activity when the last timer is gone, then forgets its token", async () => {
    const { deps, log } = fakeDeps({ devices: [device("p1")], timers: [] });
    await updateTimerActivities(JOB, deps);
    expect(log).toEqual(["send end p1", "forget activity p1"]);
  });

  test("starts an activity only once its start is claimed", async () => {
    const shows = device("p1", { activityToken: null });
    const claimed = fakeDeps({ devices: [shows], timers: [RUNNING] });
    await updateTimerActivities(JOB, claimed.deps);
    expect(claimed.log).toEqual(["claim p1", "send start p1"]);

    const taken = fakeDeps({
      devices: [shows],
      timers: [RUNNING],
      claim: false,
    });
    expect(await updateTimerActivities(JOB, taken.deps)).toMatchObject({
      sent: 0,
    });
    expect(taken.log).toEqual(["claim p1"]);
  });

  test("gives a start back when Apple did not take it, so a retry may send it", async () => {
    const { deps, log } = fakeDeps({
      devices: [device("p1", { activityToken: null })],
      timers: [RUNNING],
      outcome: () => ({ type: "retry", reason: "ServiceUnavailable" }),
    });
    expect(await updateTimerActivities(JOB, deps)).toMatchObject({
      retryable: 1,
    });
    expect(log).toEqual(["claim p1", "send start p1", "release p1"]);
  });

  test("keeps a start's claim when the network left its fate unknown, so a retry starts no second activity", async () => {
    const { deps, log } = fakeDeps({
      devices: [device("p1", { activityToken: null })],
      timers: [RUNNING],
      outcome: () => ({ type: "unconfirmed", reason: "timeout" }),
    });
    expect(await updateTimerActivities(JOB, deps)).toMatchObject({
      retryable: 1,
    });
    expect(log).toEqual(["claim p1", "send start p1"]);
  });

  test("forgets a token Apple calls dead", async () => {
    const { deps, log } = fakeDeps({
      devices: [device("p1")],
      timers: [RUNNING],
      outcome: () => ({ type: "device_gone", reason: "Unregistered" }),
    });
    await updateTimerActivities(JOB, deps);
    expect(log).toEqual(["send update p1", "forget activity p1"]);
  });

  test("reports a refusal a retry would not change", async () => {
    const { deps } = fakeDeps({
      devices: [device("p1")],
      timers: [RUNNING],
      outcome: () => ({
        type: "rejected",
        reason: "PayloadTooLarge",
        status: 413,
      }),
    });
    expect(await updateTimerActivities(JOB, deps)).toMatchObject({
      rejected: [{ reason: "PayloadTooLarge", status: 413 }],
    });
  });

  test("skips a person with no phone, or an invalid job", async () => {
    const { deps, log } = fakeDeps({ devices: [], timers: [RUNNING] });
    expect(await updateTimerActivities(JOB, deps)).toEqual({
      status: "skipped",
      reason: "no_devices",
    });
    expect(
      await updateTimerActivities({ organizationId: "", userId: "u" }, deps),
    ).toEqual({ status: "skipped", reason: "invalid_job" });
    expect(log).toEqual([]);
  });

  test("refreshes only timer owners on a renamed matter with the updated matter name", async () => {
    const workspaceId = "ws-renamed";
    const ownerWithTimer: TimerOwnerChange = {
      organizationId: brandPersistedOrganizationId(JOB.organizationId),
      userId: brandPersistedUserId("user-with-timer"),
    };
    const otherUserDevice = device("p9");
    const ownerDevice = device("p1");
    const listedOwners: string[] = [];
    const sentPushes: ApnsActivityPush[] = [];
    const deps: TimerActivityDeps = {
      listWorkspaceTimerOwners: async (workspace) => {
        expect(workspace).toEqual({
          organizationId: brandPersistedOrganizationId(JOB.organizationId),
          workspaceId: brandPersistedWorkspaceId(workspaceId),
        });
        return await Promise.resolve([ownerWithTimer]);
      },
      listDevices: async (owner) => {
        listedOwners.push(owner.userId);
        return await Promise.resolve({
          type: "complete",
          rows:
            owner.userId === ownerWithTimer.userId
              ? [ownerDevice]
              : [otherUserDevice],
        });
      },
      readTimers: async () =>
        await Promise.resolve({
          timers: [{ ...RUNNING, matterId: workspaceId }],
          matterNames: new Map([[workspaceId, "Kral Logistics Acquisition"]]),
        }),
      claimStart: async () => await Promise.resolve(true),
      releaseStart: async () => {},
      forgetToken: async () => {},
      send: async (push) => {
        sentPushes.push(push);
        return await Promise.resolve({ type: "delivered" });
      },
      now: () => NOW,
    };

    expect(
      await updateTimerActivities(
        { organizationId: JOB.organizationId, workspaceId },
        deps,
      ),
    ).toEqual({
      status: "sent",
      sent: 1,
      retryable: 0,
      rejected: [],
    });
    expect(listedOwners).toEqual([ownerWithTimer.userId]);
    expect(sentPushes).toHaveLength(1);
    const [push] = sentPushes;
    expect(push?.token).toBe(ownerDevice.activityToken ?? "");
    expect(push?.payload.aps.event).toBe("update");
    expect(
      JSON.parse(push?.payload.aps["content-state"].props ?? "{}"),
    ).toMatchObject({
      title: "Call",
      detail: "Kral Logistics Acquisition",
    });
  });

  test("refreshes a paused timer's Live Activity when its matter is renamed", async () => {
    const workspaceId = "ws-paused";
    const pausedTimer: TimerActivityTimer = {
      accumulatedSeconds: 300,
      description: null,
      id: "t-paused",
      lastResumedAt: null,
      matterId: workspaceId,
      state: "paused",
    };
    const { deps, sentPushes } = fakeDeps({
      devices: [device("p1")],
      timers: [pausedTimer],
      matterNames: new Map([[workspaceId, "Renamed Litigation"]]),
      workspaceOwners: [
        {
          organizationId: brandPersistedOrganizationId(JOB.organizationId),
          userId: brandPersistedUserId(JOB.userId),
        },
      ],
    });

    expect(
      await updateTimerActivities(
        { organizationId: JOB.organizationId, workspaceId },
        deps,
      ),
    ).toEqual({
      status: "sent",
      sent: 1,
      retryable: 0,
      rejected: [],
    });
    expect(sentPushes).toHaveLength(1);
    expect(
      JSON.parse(sentPushes[0]?.payload.aps["content-state"].props ?? "{}"),
    ).toMatchObject({
      title: "Renamed Litigation",
      running: false,
    });
  });

  test("skips a renamed matter when no active timers exist on it", async () => {
    const { deps, log } = fakeDeps({
      devices: [device("p1")],
      timers: [RUNNING],
      workspaceOwners: [],
    });
    expect(
      await updateTimerActivities(
        { organizationId: JOB.organizationId, workspaceId: "ws-empty" },
        deps,
      ),
    ).toEqual({
      status: "skipped",
      reason: "no_timers",
    });
    expect(log).toEqual([]);
  });
});

describe("scheduling", () => {
  test("queues nothing while push is off", async () => {
    const organizationId = brandPersistedOrganizationId(JOB.organizationId);
    workspaceQueued = Promise.withResolvers<undefined>();
    // Off first: a job it queued would stand before the ones awaited below.
    for (const push of ["off", "on"]) {
      const configured = () => push === "on";
      scheduleTimerActivityUpdates(
        [{ organizationId, userId: brandPersistedUserId(`user-${push}`) }],
        { configured },
      );
      scheduleWorkspaceTimerActivityUpdates(
        {
          organizationId,
          workspaceId: brandPersistedWorkspaceId(`ws-${push}`),
        },
        { configured },
      );
    }
    await workspaceQueued.promise;
    expect(queued.splice(0)).toEqual([
      { organizationId, userId: "user-on" },
      { organizationId, workspaceId: "ws-on" },
    ]);
  });
});
