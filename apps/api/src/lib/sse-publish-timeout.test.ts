import { RedisClient } from "bun";
/**
 * SSE publish against a peer that answered once and then stopped replying.
 *
 * `redis-outage.test.ts` covers the refused-connection outage, which the
 * publisher's `connectionTimeout` bounds and which `enableOfflineQueue: false`
 * turns into an immediate rejection. This is the outage neither option can
 * see: the socket is established and healthy from the client's side, so no
 * connect timer is armed and nothing is queued offline, yet a partitioned or
 * paused peer never answers the PUBLISH. Against the real client that promise
 * stays pending indefinitely, which would strand the desktop-edit-session
 * expiry task, since it awaits its publish before stamping the notification
 * column and only then releases its lease.
 *
 * Its own file because it owns a local peer that intentionally leaves one
 * command pending until the publisher timeout expires.
 */
import { afterAll, describe, expect, test } from "bun:test";

import { RESOURCE_TYPE, resourceRef } from "@stll/api-contract";
import { rejectionOf } from "@stll/property-testing/rejection";

let peerAnswers = true;
let acceptedPublishes = 0;

// Speaks just enough RESP to complete a handshake and acknowledge a PUBLISH,
// so the client reaches a genuinely connected state. Once `peerAnswers` flips,
// PUBLISH gets no reply: the connection stays open and the command has nothing
// to settle against, which is the failure under test.
const partitionedPeer = Bun.listen({
  hostname: "127.0.0.1",
  port: 0,
  socket: {
    data(socket, data) {
      const isPublish = data.toString().includes("PUBLISH");
      if (isPublish && !peerAnswers) {
        return;
      }
      if (isPublish) {
        acceptedPublishes += 1;
      }
      socket.write(isPublish ? ":0\r\n" : "+OK\r\n");
    },
  },
});

const { createSseBroadcastPublisher, SSEBroadcastError } =
  await import("@/api/lib/sse-broadcast");
const { publishWorkspaceEvent } = createSseBroadcastPublisher({
  createClient: ({ overrides }) => {
    const client = new RedisClient(
      `redis://127.0.0.1:${partitionedPeer.port}`,
      overrides,
    );
    const closeHandlers = new Set<() => void>();
    Reflect.set(client, "onclose", () => {
      for (const handler of closeHandlers) {
        handler();
      }
    });
    return {
      connect: async () => {
        await client.connect();
      },
      close: () => client.close(),
      onClose: (handler) => {
        closeHandlers.add(handler);
        return () => {
          closeHandlers.delete(handler);
        };
      },
      publish: client.publish.bind(client),
    };
  },
});
const { resourceUpdatedRealtimeEvent } = await import("@stll/api-contract");
const { brandPersistedWorkspaceId, brandPersistedEntityId } =
  await import("@/api/lib/safe-id-boundaries");

const WORKSPACE_ID = brandPersistedWorkspaceId(
  "01931f4a-0000-7000-8000-000000000001",
);
const EVENT = resourceUpdatedRealtimeEvent(
  resourceRef({
    type: RESOURCE_TYPE.ENTITY,
    id: brandPersistedEntityId("01931f4a-0000-7000-8000-000000000002"),
  }),
);

// Well above the publisher's 2s command timeout, so a merely slow publish
// still passes while one that never settles fails this test instead of
// hanging the batch.
const PUBLISH_DEADLINE_MS = 15_000;

afterAll(() => {
  partitionedPeer.stop(true);
});

describe("SSE publish against a peer that stops replying", () => {
  test(
    "publishes its first event after connecting and bounds a silent peer",
    async () => {
      await publishWorkspaceEvent(WORKSPACE_ID, EVENT);
      expect(acceptedPublishes).toBe(1);
      peerAnswers = false;

      const rejection = await rejectionOf(
        publishWorkspaceEvent(WORKSPACE_ID, EVENT),
      );

      expect(SSEBroadcastError.is(rejection)).toBe(true);
    },
    PUBLISH_DEADLINE_MS,
  );
});
