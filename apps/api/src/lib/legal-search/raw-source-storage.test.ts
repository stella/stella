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
  rawSourcePayloadKey,
  sourceBinaryRef,
} from "@/api/lib/legal-search/raw-source-storage";
import {
  checkStoredPayloadDigest,
  UNNAMED_PAYLOAD_KEY,
} from "@/api/lib/legal-search/stored-payload-digest";

test("a stored payload answers to the digest its own key was made from", async () => {
  await assertProperty(
    "a stored payload answers to the digest its own key was made from",
    fc.property(
      fc.uuid(),
      fc.uuid(),
      fc.uint8Array({ minLength: 1, maxLength: 64 }),
      fc.uint8Array({ maxLength: 64 }),
      (sourceId, documentId, bytes, others) => {
        const owner = {
          family: RAW_SOURCE_FAMILY.CASE_LAW,
          sourceId,
          documentId,
        };
        const payloadKey = rawSourcePayloadKey({ owner, data: bytes });
        const digest = payloadKey.slice(payloadKey.lastIndexOf("/") + 1);
        const differs = !Buffer.from(bytes).equals(others);
        for (const key of [
          payloadKey,
          `${legacyCaseLawRawPrefix(sourceId)}${digest}`,
          sourceBinaryRef({ ...owner, bytes, contentType: "text/plain" })
            .location,
        ]) {
          expect(checkStoredPayloadDigest({ key, bytes })).toEqual({
            type: "equal",
          });
          expect(checkStoredPayloadDigest({ key, bytes: others }).type).toBe(
            differs ? "different" : "equal",
          );
        }
        // No digest of these bytes: neither is a verdict on them.
        expect(
          checkStoredPayloadDigest({
            key: formatCorpusLocation({
              type: "packed",
              packKey: payloadKey,
              offset: 0,
              length: 1,
              sha256: digest,
            }),
            bytes,
          }),
        ).toEqual({ type: "unnamed", key: UNNAMED_PAYLOAD_KEY.PACKED });
        expect(
          checkStoredPayloadDigest({
            key: `${legacyCaseLawRawPrefix(sourceId)}${documentId}`,
            bytes,
          }),
        ).toEqual({ type: "unnamed", key: UNNAMED_PAYLOAD_KEY.OTHER });
      },
    ),
  );
});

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
