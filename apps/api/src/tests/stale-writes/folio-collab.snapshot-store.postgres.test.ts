import { panic } from "better-result";
import { eq } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { createTestClock } from "@stll/test-kit";

import { rootDb } from "@/api/db/root";
import { fields, folioCollabRooms } from "@/api/db/schema";
import store from "@/api/handlers/folio-collab/snapshot-store";
import { createResponseSet } from "@/api/http/context";
import { status } from "@/api/http/status";
import { createSafeId } from "@/api/lib/branded-types";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { testRefusesStaleWrite } from "@/api/tests/helpers/stale-write-proof";
import { storedDocumentConsumerFixture } from "@/api/tests/helpers/stored-document-consumer";

testRefusesStaleWrite(
  store,
  "a room keeps the first snapshot stored at each revision",
  async (verify) => {
    const fixture = storedDocumentConsumerFixture();
    const storage = startFakeS3();
    try {
      await fixture.seed();
      const fileName = "Terms.docx";
      const { entityId, entityVersionId, fieldId } = await fixture.addDocument({
        fileName,
        mimeType: DOCX_MIME_TYPE,
      });
      const field =
        (
          await rootDb
            .select({ propertyId: fields.propertyId })
            .from(fields)
            .where(eq(fields.id, fieldId))
        ).at(0) ?? panic("Missing file");
      const roomId = createSafeId<"folioCollabRoom">();
      await rootDb.insert(folioCollabRooms).values({
        id: roomId,
        workspaceId: fixture.workspaceId,
        entityId,
        propertyId: field.propertyId,
        baseVersionId: entityVersionId,
        sourceVersionId: entityVersionId,
        fileName,
        generation: 1,
        seedState: "claimed",
        seedClaimedAt: new Date(createTestClock().now()),
        seedClaimedBy: fixture.userId,
        docxCheckpointFileId: createSafeId<"userFile">(),
        yjsSnapshotFileId: createSafeId<"userFile">(),
      });
      const read = async () =>
        (
          await rootDb
            .select()
            .from(folioCollabRooms)
            .where(eq(folioCollabRooms.id, roomId))
        ).at(0) ?? panic("Missing room");
      const route = "/v1/folio-collab-rooms/snapshot/store";
      await verify({
        conflict: "folio_collab_snapshot_revision_changed",
        read,
        countWrites: async () => (await read()).yjsSnapshotRevision,
        open: async () => {
          const room = await read();
          return {
            expectedGeneration: room.generation,
            expectedSnapshotRevision: room.yjsSnapshotRevision,
          };
        },
        write: async (value, reading) =>
          await store.handler({
            caller: undefined,
            path: route,
            route,
            routeEntry: undefined,
            request: new Request(`https://example.test${route}`, {
              method: "POST",
            }),
            server: null,
            set: createResponseSet(),
            params: {},
            query: {},
            headers: {},
            status,
            body: {
              ...reading,
              roomId,
              snapshotBase64: Buffer.from(value).toString("base64"),
            },
          }),
      });
    } finally {
      storage.stop();
      await fixture.dispose();
    }
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
