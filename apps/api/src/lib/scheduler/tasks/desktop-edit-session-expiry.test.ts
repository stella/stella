import { describe, expect, test } from "bun:test";

import type {
  DesktopEditSessionRealtimeEvent,
  WorkspaceRealtimeEvent,
} from "@stll/api-contract";
import { rejectionOf } from "@stll/property-testing/rejection";

import { toSafeId } from "@/api/lib/branded-types";
import {
  buildExpiryAuditEvents,
  selectTransitionedExpirableSessions,
} from "@/api/lib/scheduler/tasks/desktop-edit-session-expiry-audit";
import {
  buildDesktopEditCheckpointCleanupIntents,
  UNLANDED_DESKTOP_CHECKPOINT_RETENTION_MS,
} from "@/api/lib/scheduler/tasks/desktop-edit-session-expiry-cleanup";
import {
  type ExpiredDesktopEditSessionNotification,
  publishDesktopEditSessionExpiryNotifications,
  publishDesktopEditSessionExpiryNotificationsWithRetry,
} from "@/api/lib/scheduler/tasks/desktop-edit-session-expiry-notifications";

const session = (id: string, createdBy: string) => ({
  id,
  workspaceId: toSafeId<"workspace">("019e0000-0000-7000-8000-00000000ws01"),
  organizationId: toSafeId<"organization">(
    "019e0000-0000-7000-8000-0000000org1",
  ),
  createdBy,
});

describe("buildDesktopEditCheckpointCleanupIntents", () => {
  test("queues only checkpoints that were written, after their retention", () => {
    const now = new Date("2026-10-23T12:00:00.000Z");
    const organizationId = toSafeId<"organization">(
      "019e0000-0000-7000-8000-0000000org1",
    );
    const workspaceId = toSafeId<"workspace">(
      "019e0000-0000-7000-8000-00000000ws01",
    );
    const writtenFileId = toSafeId<"userFile">(
      "019e0000-0000-7000-8000-0000000file",
    );

    const intents = buildDesktopEditCheckpointCleanupIntents({
      now,
      sessions: [
        {
          checkpointFileId: writtenFileId,
          checkpointSizeBytes: 12,
          fileType: "docx",
          organizationId,
          workspaceId,
        },
        {
          checkpointFileId: toSafeId<"userFile">(
            "019e0000-0000-7000-8000-00000empty",
          ),
          checkpointSizeBytes: null,
          fileType: "docx",
          organizationId,
          workspaceId,
        },
      ],
    });

    expect(intents).toHaveLength(1);
    expect(intents.at(0)).toEqual(
      expect.objectContaining({
        nextAttemptAt: new Date(
          now.getTime() + UNLANDED_DESKTOP_CHECKPOINT_RETENTION_MS,
        ),
        objectKey: `${organizationId}/${workspaceId}/${writtenFileId}.docx`,
        organizationId,
        status: "orphaned",
        workspaceId,
      }),
    );
  });
});

describe("buildExpiryAuditEvents", () => {
  test("selects only sessions the guarded UPDATE transitioned", () => {
    const first = session("s1", "user-1");
    const second = session("s2", "user-2");
    const third = session("s3", "user-3");
    const sessions = [first, second, third];

    expect(
      selectTransitionedExpirableSessions(sessions, new Set(["s1", "s3"])),
    ).toEqual([first, third]);
  });

  test("audits only sessions the UPDATE actually transitioned", () => {
    const sessions = [
      session("s1", "user-1"),
      session("s2", "user-2"),
      session("s3", "user-3"),
    ];

    const events = buildExpiryAuditEvents(sessions, new Set(["s1", "s3"]));

    expect(events.map(({ event }) => event.resourceId)).toEqual(["s1", "s3"]);
  });

  test("emits no events when nothing transitioned", () => {
    const events = buildExpiryAuditEvents([session("s1", "user-1")], new Set());

    expect(events).toEqual([]);
  });

  test("records the open->expired diff attributed to the lock holder", () => {
    const [event] = buildExpiryAuditEvents(
      [session("s1", "user-1")],
      new Set(["s1"]),
    );

    expect(event).toEqual({
      organizationId: toSafeId<"organization">(
        "019e0000-0000-7000-8000-0000000org1",
      ),
      userId: "user-1",
      event: {
        workspaceId: toSafeId<"workspace">(
          "019e0000-0000-7000-8000-00000000ws01",
        ),
        action: "update",
        resourceType: "desktop_edit_session",
        resourceId: "s1",
        changes: { status: { old: "open", new: "expired" } },
        metadata: { reason: "token_expired" },
      },
    });
  });
});

type PublishedEvent = {
  scope: "session" | "workspace";
  id: string;
  event: DesktopEditSessionRealtimeEvent | WorkspaceRealtimeEvent;
};

const notificationSession = (
  id: string,
  workspaceId: string,
): ExpiredDesktopEditSessionNotification => ({
  id: toSafeId<"desktopEditSession">(id),
  workspaceId: toSafeId<"workspace">(workspaceId),
});

describe("publishDesktopEditSessionExpiryNotifications", () => {
  test("publishes session close events and one entity-set update per workspace", async () => {
    const published: PublishedEvent[] = [];

    await publishDesktopEditSessionExpiryNotifications({
      publisher: {
        publishSessionEvent: async (sessionId, event) => {
          published.push({ scope: "session", id: sessionId, event });
        },
        publishWorkspaceEvent: async (workspaceId, event) => {
          published.push({ scope: "workspace", id: workspaceId, event });
        },
      },
      sessions: [
        notificationSession("session-1", "workspace-1"),
        notificationSession("session-2", "workspace-1"),
      ],
    });

    expect(published).toContainEqual({
      scope: "session",
      id: "session-1",
      event: { type: "session-closed", data: { reason: "expired" } },
    });
    expect(published).toContainEqual({
      scope: "session",
      id: "session-1",
      event: { type: "__desktop_edit_session_closed__", data: null },
    });
    expect(published).toContainEqual({
      scope: "session",
      id: "session-2",
      event: { type: "session-closed", data: { reason: "expired" } },
    });
    expect(published).toContainEqual({
      scope: "session",
      id: "session-2",
      event: { type: "__desktop_edit_session_closed__", data: null },
    });
    expect(published.filter((event) => event.scope === "workspace")).toEqual([
      {
        scope: "workspace",
        id: "workspace-1",
        event: {
          type: "resource-set.updated",
          resourceType: "entity",
        },
      },
    ]);
  });

  test("propagates publish failures so callers can retry", async () => {
    await rejectionOf(
      publishDesktopEditSessionExpiryNotifications({
        publisher: {
          publishSessionEvent: async () => {
            throw new Error("publish failed");
          },
          publishWorkspaceEvent: async () => {},
        },
        sessions: [notificationSession("session-1", "workspace-1")],
      }),
    ).then((error: unknown) => {
      if (!(error instanceof Error)) {
        throw new TypeError("Expected publish to reject with an Error");
      }
      expect(error.message).toBe("publish failed");
      return undefined;
    });
  });

  test("retries transient publish failures immediately", async () => {
    const retryDelays: number[] = [];
    let closeEventAttempts = 0;

    await publishDesktopEditSessionExpiryNotificationsWithRetry({
      publisher: {
        publishSessionEvent: async (_sessionId, event) => {
          if (event.type !== "session-closed") {
            return;
          }

          closeEventAttempts += 1;
          if (closeEventAttempts === 1) {
            throw new Error("publish failed");
          }
        },
        publishWorkspaceEvent: async () => {},
      },
      retryDelaysMs: [250],
      sessions: [notificationSession("session-1", "workspace-1")],
      sleep: async (delayMs) => {
        retryDelays.push(delayMs);
      },
    });

    expect(closeEventAttempts).toBe(2);
    expect(retryDelays).toEqual([250]);
  });

  test("propagates after retry delays are exhausted", async () => {
    const retryDelays: number[] = [];
    let closeEventAttempts = 0;

    await rejectionOf(
      publishDesktopEditSessionExpiryNotificationsWithRetry({
        publisher: {
          publishSessionEvent: async (_sessionId, event) => {
            if (event.type !== "session-closed") {
              return;
            }

            closeEventAttempts += 1;
            throw new Error("publish failed");
          },
          publishWorkspaceEvent: async () => {},
        },
        retryDelaysMs: [250, 500],
        sessions: [notificationSession("session-1", "workspace-1")],
        sleep: async (delayMs) => {
          retryDelays.push(delayMs);
        },
      }),
    ).then((error: unknown) => {
      if (!(error instanceof Error)) {
        throw new TypeError("Expected publish to reject with an Error");
      }
      expect(error.message).toBe("publish failed");
      return undefined;
    });

    expect(closeEventAttempts).toBe(3);
    expect(retryDelays).toEqual([250, 500]);
  });
});
