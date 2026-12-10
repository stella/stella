import { panic } from "better-result";
import { promisify } from "node:util";
import { zstdDecompress } from "node:zlib";
import * as v from "valibot";

import { sha256Hex } from "@stll/sha256/bun";

import type {
  BulkDecisionRecord,
  BulkPackMember,
  BulkPartClaim,
  BulkQuarantineRecord,
  BulkRawMember,
  BulkShardManifest,
} from "@/api/handlers/case-law/ingestion/bulk-transform/contract";
import {
  BULK_DECISION_RECORD,
  BULK_PART_CLAIM,
  BULK_QUARANTINE_RECORD,
  BULK_SHARD_FILES,
  BULK_SHARD_MANIFEST,
} from "@/api/handlers/case-law/ingestion/bulk-transform/contract";
import { zstdDecompressToStringBounded } from "@/api/lib/compression";
import { LIMITS } from "@/api/lib/limits";

const zstdDecompressBounded = promisify(zstdDecompress);

/**
 * Ceiling on one shard's decoded line file. A shard holds about 5,000
 * decisions of about 12 KB of JSON each; the ceiling bounds what a corrupt
 * frame could make the reader allocate, far above any honest shard.
 */
const SHARD_LINES_MAX_BYTES = 1024 * 1024 * 1024;

/** Reads one file of a shard; the loader reads S3, the sample a directory. */
export type BulkShardFileSource = (name: string) => Promise<Uint8Array>;

const checked = (
  name: string,
  bytes: Uint8Array,
  expected: { sha256: string; bytes: number },
): Uint8Array =>
  bytes.byteLength === expected.bytes && sha256Hex(bytes) === expected.sha256
    ? bytes
    : panic(`Bulk shard file ${name} does not match its manifest`);

const jsonLines = async <T>(
  bytes: Uint8Array,
  schema: v.GenericSchema<unknown, T>,
): Promise<T[]> => {
  const text = await zstdDecompressToStringBounded(
    bytes,
    SHARD_LINES_MAX_BYTES,
  );
  return text
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => v.parse(schema, JSON.parse(line)));
};

/** Ceiling on a claim object; an honest one is a few hundred bytes. */
const BULK_PART_CLAIM_MAX_BYTES = 4096;

/** Read a part's claim object: strict UTF-8 JSON in the claim's schema. */
export const readBulkPartClaim = (bytes: Uint8Array): BulkPartClaim =>
  bytes.byteLength > BULK_PART_CLAIM_MAX_BYTES
    ? panic("A bulk part claim is larger than any claim")
    : v.parse(
        BULK_PART_CLAIM,
        JSON.parse(
          new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
            bytes,
          ),
        ),
      );

/**
 * Read a complete shard: its manifest, then every file checked against it.
 * A shard without a manifest is not complete and is never read.
 */
export const readBulkShard = async (
  source: BulkShardFileSource,
): Promise<{
  manifest: BulkShardManifest;
  decisions: BulkDecisionRecord[];
  quarantined: BulkQuarantineRecord[];
  members: Uint8Array;
}> => {
  const manifest = v.parse(
    BULK_SHARD_MANIFEST,
    JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(
        await source(BULK_SHARD_FILES.MANIFEST),
      ),
    ),
  );
  const read = async (name: keyof BulkShardManifest["files"]) =>
    checked(name, await source(name), manifest.files[name]);
  const decisions = await jsonLines(
    await read(BULK_SHARD_FILES.DECISIONS),
    BULK_DECISION_RECORD,
  );
  const quarantined = await jsonLines(
    await read(BULK_SHARD_FILES.QUARANTINE),
    BULK_QUARANTINE_RECORD,
  );
  if (
    decisions.length !== manifest.decisions ||
    quarantined.length !== manifest.quarantined
  ) {
    return panic(`Bulk shard ${manifest.shardId} counts differ from its lines`);
  }
  const members = await read(BULK_SHARD_FILES.MEMBERS);
  // Every member is checked now, so a shard is accepted whole or not at
  // all, and the member file holds nothing the lines do not name.
  const ranges = [
    ...decisions.flatMap(({ raw, payload }) => [
      raw.member,
      ...(payload.type === "corpus" ? payload.members : []),
    ]),
    ...quarantined.flatMap(({ raw }) => (raw === null ? [] : [raw.member])),
  ];
  // The writer appends members in order, so their ranges tile the file:
  // each starts where the one before it ended.
  let cursor = 0;
  for (const range of ranges.toSorted((a, b) => a.offset - b.offset)) {
    if (range.offset !== cursor) {
      return panic(
        `Bulk shard ${manifest.shardId} members overlap or leave a gap at ${cursor}`,
      );
    }
    memberRange(members, range);
    cursor += range.length;
  }
  if (cursor !== members.byteLength) {
    return panic(
      `Bulk shard ${manifest.shardId} member file holds bytes no line names`,
    );
  }
  return { manifest, decisions, quarantined, members };
};

/** A member's range of the member file, checked against its digest. */
const memberRange = (
  members: Uint8Array,
  {
    offset,
    length,
    sha256,
  }: Pick<BulkPackMember, "offset" | "length" | "sha256">,
): Uint8Array => {
  const bytes = members.subarray(offset, offset + length);
  return bytes.byteLength === length && sha256Hex(bytes) === sha256
    ? bytes
    : panic(`Bulk member at ${offset} does not match its digest`);
};

/** A pack member's stored bytes, exactly as a pack takes them. */
export const bulkPackMemberBytes = (
  members: Uint8Array,
  member: BulkPackMember,
): Uint8Array => memberRange(members, member);

/**
 * The raw envelope's travelling frame, which a pack keeps as it is, and the
 * hash of the envelope it decodes to, which the pack's footer records: the
 * frame's digest is checked before it is decoded.
 */
export const bulkRawMemberFrame = async (
  members: Uint8Array,
  member: BulkRawMember,
): Promise<{ frame: Uint8Array; contentHash: string }> => ({
  frame: memberRange(members, member),
  contentHash: sha256Hex(await bulkRawMemberBytes(members, member)),
});

/** The raw envelope's stored bytes, decoded from its travelling frame. */
export const bulkRawMemberBytes = async (
  members: Uint8Array,
  member: BulkRawMember,
): Promise<Uint8Array> => {
  if (member.decodedBytes > LIMITS.corpusPayloadMaxDecompressedBytes) {
    return panic(`Bulk raw member at ${member.offset} declares too many bytes`);
  }
  const decoded = new Uint8Array(
    await zstdDecompressBounded(memberRange(members, member), {
      // zlib takes no zero ceiling; an empty envelope is checked below.
      maxOutputLength: Math.max(1, member.decodedBytes),
    }),
  );
  return decoded.byteLength === member.decodedBytes
    ? decoded
    : panic(`Bulk raw member at ${member.offset} decodes to another size`);
};
