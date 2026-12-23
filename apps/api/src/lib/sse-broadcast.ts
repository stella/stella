import { TaggedError } from "better-result";

import {
  type DesktopEditSessionRealtimeEvent,
  type OrganizationRealtimeEvent,
  parseDesktopEditSessionRealtimeEvent,
  parseOrganizationRealtimeEvent,
  parseUserRealtimeEvent,
  parseWorkspaceRealtimeEvent,
  type UserRealtimeEvent,
  type WorkspaceRealtimeEvent,
} from "@stll/api-contract";
import { valkeyChannel } from "@stll/redis-config/channels";

import type { SafeId } from "@/api/lib/branded-types";
import { withCommandTimeout } from "@/api/lib/rate-limit/redis-command-timeout";
import {
  createLazyRedisClient,
  createRedisClient,
} from "@/api/lib/redis-client";

/**
 * Redis pub/sub channel for cross-instance SSE broadcasts. Delivery is
 * best-effort by design; receivers tolerate lost messages (`sse.ts` falls back
 * to inline local delivery while its subscriber is detached).
 */
export const REDIS_CHANNEL = valkeyChannel("sse-broadcast");

export const INSTANCE_ID = `api:${process.pid}:${Bun.randomUUIDv7()}`;

type RedisPayload =
  | {
      scope: "organization";
      id: string;
      event: OrganizationRealtimeEvent;
      originInstanceId?: string | undefined;
      deliveredInline?: boolean | undefined;
    }
  | {
      scope: "session";
      id: string;
      event: DesktopEditSessionRealtimeEvent;
      originInstanceId?: string | undefined;
    }
  | {
      scope: "workspace";
      id: string;
      event: WorkspaceRealtimeEvent;
      originInstanceId?: string | undefined;
      deliveredInline?: boolean | undefined;
    }
  | {
      scope: "workspace-access-revoked";
      id: string;
      userId: string;
      originInstanceId?: string | undefined;
    }
  | {
      scope: "user";
      id: string;
      organizationId: string;
      event: UserRealtimeEvent;
      originInstanceId?: string | undefined;
      deliveredInline?: boolean | undefined;
    }
  | {
      scope: "user-access-revoked";
      id: string;
      organizationId: string;
      originInstanceId?: string | undefined;
    }
  | {
      /** The MCP tools an organisation, or one of its members, may see changed. */
      scope: "mcp-tool-projection";
      /** The organisation id. */
      id: string;
      userId?: string | undefined;
      originInstanceId?: string | undefined;
    }
  | {
      /** A chat turn was released for another API task to adopt. */
      scope: "chat-turn-handover";
      /** The turn id. */
      id: string;
      organizationId: string;
      threadId: string;
      userId: string;
      originInstanceId?: string | undefined;
    };

/**
 * Origin metadata for workspace/organization broadcasts. `originInstanceId`
 * identifies the publishing instance and `deliveredInline` records whether that
 * instance already delivered the event to its local clients inline (during a
 * subscriber attach window). A receiver drops its own looped-back copy only
 * when both hold, keeping own events exactly-once without dropping other
 * instances' events. Both are optional so a message from an
 * older-format publisher during a rolling deploy still delivers.
 */
type PublishOptions = {
  originInstanceId?: string | undefined;
  deliveredInline?: boolean | undefined;
};

export class SSEBroadcastError extends TaggedError("SSEBroadcastError")<{
  message: string;
  cause: unknown;
  scope: RedisPayload["scope"];
}> {}

export const parseRedisPayload = (raw: string): RedisPayload | null => {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null) {
    return null;
  }
  if (!("scope" in parsed)) {
    return null;
  }

  const scope = parsed.scope;
  if (
    scope !== "workspace" &&
    scope !== "organization" &&
    scope !== "session" &&
    scope !== "workspace-access-revoked" &&
    scope !== "user" &&
    scope !== "user-access-revoked" &&
    scope !== "mcp-tool-projection" &&
    scope !== "chat-turn-handover"
  ) {
    return null;
  }
  if (!("id" in parsed) || typeof parsed.id !== "string") {
    return null;
  }

  const originInstanceId =
    "originInstanceId" in parsed && typeof parsed.originInstanceId === "string"
      ? parsed.originInstanceId
      : undefined;

  if (scope === "chat-turn-handover") {
    return "organizationId" in parsed &&
      typeof parsed.organizationId === "string" &&
      "threadId" in parsed &&
      typeof parsed.threadId === "string" &&
      "userId" in parsed &&
      typeof parsed.userId === "string"
      ? {
          scope,
          id: parsed.id,
          organizationId: parsed.organizationId,
          threadId: parsed.threadId,
          userId: parsed.userId,
          originInstanceId,
        }
      : null;
  }

  if (scope === "mcp-tool-projection") {
    if (!("userId" in parsed)) {
      return { scope, id: parsed.id, originInstanceId };
    }
    return typeof parsed.userId === "string"
      ? { scope, id: parsed.id, userId: parsed.userId, originInstanceId }
      : null;
  }

  if (scope === "user" || scope === "user-access-revoked") {
    if (
      !("organizationId" in parsed) ||
      typeof parsed.organizationId !== "string"
    ) {
      return null;
    }
    const { organizationId } = parsed;
    if (scope === "user-access-revoked") {
      return { scope, id: parsed.id, organizationId, originInstanceId };
    }
    if (!("event" in parsed)) {
      return null;
    }
    const userEvent = parseUserRealtimeEvent(parsed.event);
    return userEvent
      ? {
          scope,
          id: parsed.id,
          organizationId,
          event: userEvent,
          originInstanceId,
          deliveredInline:
            "deliveredInline" in parsed &&
            typeof parsed.deliveredInline === "boolean"
              ? parsed.deliveredInline
              : undefined,
        }
      : null;
  }

  if (scope === "workspace-access-revoked") {
    if (!("userId" in parsed) || typeof parsed.userId !== "string") {
      return null;
    }
    return {
      scope,
      id: parsed.id,
      userId: parsed.userId,
      originInstanceId,
    };
  }

  if (!("event" in parsed)) {
    return null;
  }

  if (scope === "session") {
    const event = parseDesktopEditSessionRealtimeEvent(parsed.event);
    return event ? { scope, id: parsed.id, event, originInstanceId } : null;
  }

  const deliveredInline =
    "deliveredInline" in parsed && typeof parsed.deliveredInline === "boolean"
      ? parsed.deliveredInline
      : undefined;

  if (scope === "organization") {
    const event = parseOrganizationRealtimeEvent(parsed.event);
    return event
      ? { scope, id: parsed.id, event, originInstanceId, deliveredInline }
      : null;
  }

  const event = parseWorkspaceRealtimeEvent(parsed.event);
  return event
    ? { scope, id: parsed.id, event, originInstanceId, deliveredInline }
    : null;
};

/**
 * Bound the publisher the way every other coordination facade is bounded. On
 * the client's defaults an unreachable Valkey buffers the PUBLISH in the
 * offline queue and the promise never settles, which turns a best-effort
 * broadcast into an unbounded wait: the desktop-edit-session expiry task
 * awaits its publishes, so it would hold its lease forever instead of failing
 * and rescheduling, and `sse.ts` would accumulate one pending promise per
 * event for the length of the outage.
 *
 * Refusing to buffer is the right trade here: pub/sub delivery is already
 * best-effort, and `broadcast`/`broadcastToOrganization` deliver to this
 * instance's own clients regardless of the publish outcome.
 */
const PUBLISH_CONNECT_TIMEOUT_MS = 2000;

/**
 * Readiness and PUBLISH have separate bounds. A peer that accepts the
 * connection and then stops replying (a partitioned node, a paused process)
 * leaves the PUBLISH itself outstanding forever, so the command is raced too.
 */
const PUBLISH_COMMAND_TIMEOUT_MS = 2000;

type PublisherClient = Pick<
  ReturnType<typeof createRedisClient>,
  "publish" | "connect" | "close" | "onClose"
>;
type CreatePublisherClient = (
  options: Parameters<typeof createRedisClient>[0],
) => PublisherClient;

export const createSseBroadcastPublisher = ({
  createClient = createRedisClient,
}: { createClient?: CreatePublisherClient | undefined } = {}) => {
  const publisher = createLazyRedisClient(
    () =>
      createClient({
        storeClass: "cache",
        overrides: {
          connectionTimeout: PUBLISH_CONNECT_TIMEOUT_MS,
          enableOfflineQueue: false,
        },
      }),
    {
      connectPolicy: "once",
      connectTimeout: { timeoutMs: PUBLISH_CONNECT_TIMEOUT_MS },
    },
  );

  const inFlight = new Set<Set<() => void>>();

  const sendRedisPayload = async (payload: RedisPayload): Promise<void> => {
    try {
      const client = await publisher.ready();
      await withCommandTimeout({
        command: client.publish(REDIS_CHANNEL, JSON.stringify(payload)),
        commandTimeoutMs: PUBLISH_COMMAND_TIMEOUT_MS,
        label: "SSE broadcast publish",
      });
    } catch (error: unknown) {
      throw new SSEBroadcastError({
        message: "SSE broadcast publish failed.",
        cause: error,
        scope: payload.scope,
      });
    }
  };

  const publishRedisPayload = async (payload: RedisPayload): Promise<void> => {
    const onDone = new Set<() => void>();
    inFlight.add(onDone);
    try {
      await sendRedisPayload(payload);
    } finally {
      inFlight.delete(onDone);
      for (const notify of onDone) {
        notify();
      }
    }
  };

  return {
    /**
     * Resolves once every publish started so far has succeeded or failed. A
     * program that exits by itself waits for this before it does; each caller
     * still receives its own failure.
     */
    settled: async (): Promise<void> => {
      const waiting = [...inFlight];
      if (waiting.length === 0) {
        return;
      }
      await new Promise<void>((resolve) => {
        let remaining = waiting.length;
        const done = () => {
          remaining -= 1;
          if (remaining === 0) {
            resolve();
          }
        };
        for (const onDone of waiting) {
          onDone.add(done);
        }
      });
    },
    publishSessionEvent: async (
      sessionId: SafeId<"desktopEditSession">,
      event: DesktopEditSessionRealtimeEvent,
      options: { originInstanceId?: string | undefined } = {},
    ): Promise<void> => {
      await publishRedisPayload({
        scope: "session",
        id: sessionId,
        event,
        originInstanceId: options.originInstanceId,
      });
    },
    publishWorkspaceEvent: async (
      workspaceId: SafeId<"workspace">,
      event: WorkspaceRealtimeEvent,
      options: PublishOptions = {},
    ): Promise<void> => {
      await publishRedisPayload({
        scope: "workspace",
        id: workspaceId,
        event,
        originInstanceId: options.originInstanceId,
        deliveredInline: options.deliveredInline,
      });
    },
    publishWorkspaceAccessRevoked: async (
      workspaceId: SafeId<"workspace">,
      userId: SafeId<"user">,
      options: { originInstanceId?: string | undefined } = {},
    ): Promise<void> => {
      await publishRedisPayload({
        scope: "workspace-access-revoked",
        id: workspaceId,
        userId,
        originInstanceId: options.originInstanceId,
      });
    },
    publishOrganizationEvent: async (
      organizationId: SafeId<"organization">,
      event: OrganizationRealtimeEvent,
      options: PublishOptions = {},
    ): Promise<void> => {
      await publishRedisPayload({
        scope: "organization",
        id: organizationId,
        event,
        originInstanceId: options.originInstanceId,
        deliveredInline: options.deliveredInline,
      });
    },
    publishUserEvent: async (
      userId: SafeId<"user">,
      organizationId: SafeId<"organization">,
      event: UserRealtimeEvent,
      options: PublishOptions = {},
    ): Promise<void> => {
      await publishRedisPayload({
        scope: "user",
        id: userId,
        organizationId,
        event,
        originInstanceId: options.originInstanceId,
        deliveredInline: options.deliveredInline,
      });
    },
    publishMcpToolProjectionChange: async (
      {
        organizationId,
        userId,
      }: {
        organizationId: SafeId<"organization">;
        userId?: SafeId<"user"> | undefined;
      },
      options: { originInstanceId?: string | undefined } = {},
    ): Promise<void> => {
      await publishRedisPayload({
        scope: "mcp-tool-projection",
        id: organizationId,
        userId,
        originInstanceId: options.originInstanceId,
      });
    },
    publishChatTurnHandover: async (
      {
        organizationId,
        threadId,
        turnId,
        userId,
      }: {
        organizationId: SafeId<"organization">;
        threadId: SafeId<"chatThread">;
        turnId: SafeId<"chatTurn">;
        userId: SafeId<"user">;
      },
      options: { originInstanceId?: string | undefined } = {},
    ): Promise<void> => {
      await publishRedisPayload({
        scope: "chat-turn-handover",
        id: turnId,
        organizationId,
        threadId,
        userId,
        originInstanceId: options.originInstanceId,
      });
    },
    publishUserAccessRevoked: async (
      userId: SafeId<"user">,
      organizationId: SafeId<"organization">,
      options: { originInstanceId?: string | undefined } = {},
    ): Promise<void> => {
      await publishRedisPayload({
        scope: "user-access-revoked",
        id: userId,
        organizationId,
        originInstanceId: options.originInstanceId,
      });
    },
  };
};

export type SseBroadcastPublisher = ReturnType<
  typeof createSseBroadcastPublisher
>;

/** The process-wide publisher; its Redis connection opens on first publish. */
export const defaultSseBroadcastPublisher: SseBroadcastPublisher =
  createSseBroadcastPublisher();

export const { publishSessionEvent, publishWorkspaceEvent } =
  defaultSseBroadcastPublisher;
