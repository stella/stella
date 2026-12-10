import { Result } from "better-result";

import { BulkLoadRefusedError } from "@/api/handlers/case-law/ingestion/bulk-load/refusal";
import type { BulkDecisionRecord } from "@/api/handlers/case-law/ingestion/bulk-transform/contract";
import { bulkRawMemberFrame } from "@/api/handlers/case-law/ingestion/bulk-transform/shard-reader";
import {
  PACK_MEMBER_KINDS,
  type PackMemberKind,
} from "@/api/lib/legal-search/corpus-pack";
import type { FramedCorpusMember } from "@/api/lib/legal-search/corpus-pack-batch";

const RAW_KIND_NAME: string = "raw";

/**
 * The pack member kind a raw envelope is stored as, once the pack owner
 * defines it. Until then it is undefined, so nothing can address a raw
 * member, and the loader refuses every chunk that carries one rather than
 * storing raw any other way: a raw envelope is stored as a member of its
 * decision's pack, never as an object of its own.
 */
export const RAW_PACK_MEMBER_KIND: PackMemberKind | undefined =
  PACK_MEMBER_KINDS.find((kind) => kind === RAW_KIND_NAME);

/**
 * A decision record's raw envelope as the member its pack takes: the frame
 * the transform shipped, kept as it is, under the hash of the envelope it
 * decodes to. Refused while packs take no raw member, and for a record with
 * no document, whose pack holds nothing an upload reservation would own.
 */
export const bulkRawPackMember = async (
  members: Uint8Array,
  { sourceDocumentId, raw, payload }: BulkDecisionRecord,
): Promise<Result<FramedCorpusMember, BulkLoadRefusedError>> => {
  const kind = RAW_PACK_MEMBER_KIND;
  if (kind === undefined) {
    return Result.err(
      new BulkLoadRefusedError({
        message:
          "Packs take no raw member yet; a chunk is loaded once its raw envelopes can ride in its pack",
        refusal: { type: "raw-unpackable", reason: "kind-undefined" },
      }),
    );
  }
  if (payload.type !== "corpus") {
    return Result.err(
      new BulkLoadRefusedError({
        message: `Publisher document ${sourceDocumentId} has no document, so its raw envelope has no pack to ride in`,
        refusal: { type: "raw-unpackable", reason: "no-document" },
      }),
    );
  }
  const { frame, contentHash } = await bulkRawMemberFrame(members, raw.member);
  return Result.ok({
    kind,
    contentHash,
    bytes: frame,
    sha256: raw.member.sha256,
  });
};
