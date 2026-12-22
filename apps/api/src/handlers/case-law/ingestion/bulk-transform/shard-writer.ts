import { panic } from "better-result";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import * as v from "valibot";

// parser-output-unchanged: list operations retain element order, numeric bounds and predicate ordering.
import { pushEach } from "@stll/collections";
import { sha256Hex } from "@stll/sha256/bun";

import type {
  BulkDecisionRecord,
  BulkPartClaim,
  BulkShardManifest,
} from "@/api/handlers/case-law/ingestion/bulk-transform/contract";
import {
  BULK_DECISION_RECORD,
  BULK_NAME,
  BULK_QUARANTINE_RECORD,
  BULK_SHARD_FILES,
  BULK_SHARD_MANIFEST,
  BULK_TRANSFORM_CONTRACT_VERSION,
} from "@/api/handlers/case-law/ingestion/bulk-transform/contract";
import type { PlannedBulkDecision } from "@/api/handlers/case-law/ingestion/bulk-transform/plan-bulk-decision";
import { readBulkPartClaim } from "@/api/handlers/case-law/ingestion/bulk-transform/shard-reader";
import { zstdCompressAsync } from "@/api/lib/compression";

type ShardIdentity = Omit<
  BulkShardManifest,
  "contractVersion" | "decisions" | "quarantined" | "files"
>;

/** A part's claim object as stored: only bytes its reader accepts. */
export const encodeBulkPartClaim = (claim: BulkPartClaim): Uint8Array => {
  const bytes = new TextEncoder().encode(`${JSON.stringify(claim)}\n`);
  readBulkPartClaim(bytes);
  return bytes;
};

/**
 * Collect one shard's planned decisions and write it under `shardsRoot`.
 *
 * The shard is built in a temporary directory and renamed into place with
 * its manifest already inside, so a reader that lists shards by manifest
 * never sees part of one, and a run that stops redoes only shards that
 * have none. Every line is checked against the contract before it is
 * written: the loader reads exactly what the schema admits.
 */
export const openBulkShard = (identity: ShardIdentity) => {
  // Checked before anything is collected: the names become paths.
  v.parse(BULK_NAME, identity.runId);
  v.parse(BULK_NAME, identity.shardId);
  const members: Uint8Array[] = [];
  let memberBytes = 0;
  const decisions: string[] = [];
  const quarantined: string[] = [];

  const add = async (planned: PlannedBulkDecision): Promise<void> => {
    const { contentType, member } = planned.record.raw;
    const frame = await zstdCompressAsync(member.bytes);
    // Nothing below awaits or touches the shard before the line passed its
    // schema: a refused record leaves no member bytes behind.
    const placed: Uint8Array[] = [];
    let end = memberBytes;
    const place = (bytes: Uint8Array) => {
      const range = {
        sha256: sha256Hex(bytes),
        offset: end,
        length: bytes.byteLength,
      };
      placed.push(bytes);
      end += bytes.byteLength;
      return range;
    };
    const raw: BulkDecisionRecord["raw"] = {
      contentType,
      member: {
        kind: "raw",
        encoding: "zstd",
        decodedBytes: member.bytes.byteLength,
        ...place(frame),
      },
    };
    switch (planned.type) {
      case "admitted": {
        const { payload } = planned.record;
        const record: BulkDecisionRecord = {
          ...planned.record,
          raw,
          payload:
            payload.type === "inline"
              ? payload
              : {
                  type: "corpus",
                  contentHash: payload.contentHash,
                  fulltextBytes: payload.fulltextBytes,
                  members: payload.members.map(({ kind, bytes }) => ({
                    kind,
                    ...place(bytes),
                  })),
                },
        };
        decisions.push(JSON.stringify(v.parse(BULK_DECISION_RECORD, record)));
        break;
      }
      case "quarantined": {
        const record = { ...planned.record, raw };
        quarantined.push(
          JSON.stringify(v.parse(BULK_QUARANTINE_RECORD, record)),
        );
        break;
      }
      default:
        planned satisfies never;
        panic("Unhandled bulk plan");
    }
    pushEach(members, placed);
    memberBytes = end;
  };

  const write = async (shardsRoot: string): Promise<BulkShardManifest> => {
    const final = path.join(shardsRoot, identity.shardId);
    const temporary = path.join(
      shardsRoot,
      `.${identity.shardId}.tmp-${process.pid}`,
    );
    await rm(temporary, { recursive: true, force: true });
    await mkdir(temporary, { recursive: true });
    try {
      return await writeInto(temporary, final);
    } finally {
      // Renamed away on success; on failure nothing half-built stays behind.
      await rm(temporary, { recursive: true, force: true });
    }
  };

  const writeInto = async (
    temporary: string,
    final: string,
  ): Promise<BulkShardManifest> => {
    const jsonl = async (lines: readonly string[]) =>
      await zstdCompressAsync(
        lines.length === 0 ? "" : `${lines.join("\n")}\n`,
      );
    const files = {
      [BULK_SHARD_FILES.DECISIONS]: await jsonl(decisions),
      [BULK_SHARD_FILES.QUARANTINE]: await jsonl(quarantined),
      [BULK_SHARD_FILES.MEMBERS]: Buffer.concat(members),
    };
    for (const [name, bytes] of Object.entries(files)) {
      await writeFile(path.join(temporary, name), bytes);
    }
    const describe = (bytes: Uint8Array) => ({
      sha256: sha256Hex(bytes),
      bytes: bytes.byteLength,
    });
    const manifest = v.parse(BULK_SHARD_MANIFEST, {
      ...identity,
      contractVersion: BULK_TRANSFORM_CONTRACT_VERSION,
      decisions: decisions.length,
      quarantined: quarantined.length,
      files: {
        [BULK_SHARD_FILES.DECISIONS]: describe(
          files[BULK_SHARD_FILES.DECISIONS],
        ),
        [BULK_SHARD_FILES.QUARANTINE]: describe(
          files[BULK_SHARD_FILES.QUARANTINE],
        ),
        [BULK_SHARD_FILES.MEMBERS]: describe(files[BULK_SHARD_FILES.MEMBERS]),
      },
    });
    await writeFile(
      path.join(temporary, BULK_SHARD_FILES.MANIFEST),
      `${JSON.stringify(manifest, null, 2)}\n`,
    );
    await rename(temporary, final);
    return manifest;
  };

  return { add, write };
};
