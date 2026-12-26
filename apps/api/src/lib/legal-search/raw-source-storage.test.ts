import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { formatCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import {
  classifyCaseLawRawKey,
  legacyCaseLawRawPrefix,
  RAW_KEY_OWNERSHIP,
  RAW_SOURCE_FAMILY,
  rawDocumentPayloadKey,
} from "@/api/lib/legal-search/raw-source-storage";

test("raw ownership distinguishes packed addresses from mixed object layouts", async () => {
  await assertProperty(
    "raw ownership distinguishes packed addresses from mixed object layouts",
    fc.property(
      fc.uuid(),
      fc.uuid(),
      fc.uint8Array({ minLength: 32, maxLength: 32 }),
      fc.nat(),
      fc.integer({ min: 1, max: 256_000 }),
      (sourceId, documentId, digest, offset, length) => {
        const owner = {
          family: RAW_SOURCE_FAMILY.CASE_LAW,
          sourceId,
          documentId,
        };
        const sha256 = Buffer.from(digest).toString("hex");
        const own = rawDocumentPayloadKey(owner, sha256);
        const packed = formatCorpusLocation({
          type: "packed",
          packKey: own,
          offset,
          length,
          sha256,
        });
        const addresses = [
          packed,
          own,
          `${legacyCaseLawRawPrefix(sourceId)}${sha256}`,
          rawDocumentPayloadKey(
            { ...owner, documentId: `${documentId}-retired` },
            sha256,
          ),
        ];
        expect(new Set(addresses).size).toBe(addresses.length);
        expect(
          addresses.map((address) => classifyCaseLawRawKey(address, owner)),
        ).toEqual([
          RAW_KEY_OWNERSHIP.PACKED,
          RAW_KEY_OWNERSHIP.OWN,
          RAW_KEY_OWNERSHIP.LEGACY,
          RAW_KEY_OWNERSHIP.FOREIGN,
        ]);
      },
    ),
  );
});
