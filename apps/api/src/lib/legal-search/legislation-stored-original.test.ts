import { Result } from "better-result";
import { expect, test } from "bun:test";

import { toSafeId } from "@/api/lib/branded-types";
import { readLegislationOriginal } from "@/api/lib/legal-search/legislation-stored-original";
import {
  RAW_SOURCE_FAMILY,
  rawSourcePayloadKey,
} from "@/api/lib/legal-search/raw-source-storage";

test("an original with invalid UTF-8 cannot establish publisher wording", async () => {
  const sourceId = toSafeId<"legislationSource">(
    "0198e331-e578-7000-8000-0000000003a1",
  );
  const data = new Uint8Array([0xc3, 0x28]);
  const key = rawSourcePayloadKey({
    owner: { family: RAW_SOURCE_FAMILY.LEGISLATION, sourceId },
    data,
  });
  expect(
    await readLegislationOriginal({
      sourceId,
      key,
      read: async () => await Promise.resolve(Result.ok(data)),
    }),
  ).toEqual({ type: "unproven" });
});
