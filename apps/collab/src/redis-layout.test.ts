import { expect, test } from "bun:test";

import { toFolioCollabRoomName } from "@stll/api-contract/folio-collab";
import { toSafeId } from "@stll/api-contract/safe-id";
import {
  collabRoomAuthorityLeaseKey,
  coordinationKey,
  FOLIO_COLLAB_REDIS_SCOPE,
} from "@stll/redis-config/keys";

// Hocuspocus spells a room's channel `<prefix>:<document name>` and its lock
// `<prefix>:<document name>:lock`; the room name makes both the key owner's
// layout, with the room id as the hashtag the authority lease shares.
test("Hocuspocus room channels, locks and the authority lease share the room's slot", () => {
  const roomId = toSafeId<"folioCollabRoom">(
    "01993f60-b9d0-7000-8000-000000000001",
  );
  const roomName = toFolioCollabRoomName(roomId);

  expect(`${FOLIO_COLLAB_REDIS_SCOPE}:${roomName}`).toBe(
    coordinationKey({ scope: FOLIO_COLLAB_REDIS_SCOPE, slot: roomId }),
  );
  expect(`${FOLIO_COLLAB_REDIS_SCOPE}:${roomName}:lock`).toBe(
    coordinationKey({
      scope: FOLIO_COLLAB_REDIS_SCOPE,
      slot: roomId,
      suffix: "lock",
    }),
  );
  const lease: string = collabRoomAuthorityLeaseKey(roomName);
  expect(lease).toBe(`collab:authority:{${roomId}}`);
});
