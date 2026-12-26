import { expect, test } from "bun:test";

import fixtures from "@stll/api-contract/desktop-edit-responses.fixtures";

import { toSafeId } from "@/api/lib/branded-types";
import {
  checkpointReply,
  finalizedReply,
  noChangesReply,
} from "@/api/lib/entities/desktop-edit-responses";

const serialized = async (value: unknown): Promise<unknown> =>
  await Response.json(value).json();

test("stored checkpoints and replays send the same time and next token", async () => {
  const saved = {
    checkpointedAt: new Date("2026-03-04T05:06:07Z").toISOString(),
    rotatedSessionToken: "a".repeat(64),
    suggestions: { type: "absent" } as const,
  };
  expect(await serialized(checkpointReply({ ...saved, noop: false }))).toEqual(
    fixtures.stored,
  );
  expect(await serialized(checkpointReply({ ...saved, noop: true }))).toEqual(
    fixtures.replay,
  );
});

test("both finish outcomes match the desktop decoder fixtures", async () => {
  const result = finalizedReply({
    entityId: toSafeId<"entity">(fixtures.finalized.entityId),
    fieldId: toSafeId<"field">(fixtures.finalized.fieldId),
    fileType: "docx",
    versionId: toSafeId<"entityVersion">(fixtures.finalized.versionId),
    versionNumber: 2,
  });
  expect(await serialized(result)).toEqual(fixtures.finalized);
  expect(await serialized(noChangesReply())).toEqual(fixtures.unchanged);
});
