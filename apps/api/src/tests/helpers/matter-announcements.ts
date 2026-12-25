import type { ResourceType } from "@stll/api-contract";
import { REALTIME_EVENT_TYPE } from "@stll/api-contract/realtime-events";

import { startSse, stopSse } from "@/api/lib/sse";
import {
  createSseBroadcastPublisher,
  parseRedisPayload,
} from "@/api/lib/sse-broadcast";

/**
 * Records which matters are told that a resource of theirs changed, as every
 * other API process would hear it. One recorder per test process: it starts
 * the process's event delivery until `stop`.
 */
export const recordMatterAnnouncements = (resourceType: ResourceType) => {
  const matters: string[] = [];
  const publisher = createSseBroadcastPublisher({
    createClient: () => ({
      connect: async () => undefined,
      close: () => undefined,
      onClose: () => () => undefined,
      publish: async (_channel, raw) => {
        const payload = parseRedisPayload(raw);
        if (
          payload?.scope === "workspace" &&
          payload.event.type === REALTIME_EVENT_TYPE.RESOURCE_SET_UPDATED &&
          payload.event.resourceType === resourceType
        ) {
          matters.push(payload.id);
        }
        return 1;
      },
    }),
  });
  startSse(
    {
      sessions: async () => new Set(),
      user: async () => ({ member: false, liveSessionIds: new Set() }),
      workspace: async () => new Set(),
    },
    {
      createClient: () => ({
        close: () => undefined,
        connected: true,
        onReconnect: () => () => undefined,
        subscribe: async () => 1,
      }),
      publisher,
    },
  );
  return {
    /** The matters announced since the last call, once every send has ended. */
    take: async () => {
      await publisher.settled();
      return matters.splice(0);
    },
    stop: stopSse,
  };
};
