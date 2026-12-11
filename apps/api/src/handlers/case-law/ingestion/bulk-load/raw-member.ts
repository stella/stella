import type { BulkDecisionRecord } from "@/api/handlers/case-law/ingestion/bulk-transform/contract";
import { bulkRawMemberFrame } from "@/api/handlers/case-law/ingestion/bulk-transform/shard-reader";
import type { PackMemberKind } from "@/api/lib/legal-search/corpus-pack";
import type { FramedCorpusMember } from "@/api/lib/legal-search/corpus-pack-batch";

/** The pack member kind a raw envelope is stored as. */
export const RAW_PACK_MEMBER_KIND = "raw" satisfies PackMemberKind;

/**
 * A decision record's raw envelope as the member its pack takes: the frame
 * the transform shipped, kept as it is, under the hash of the envelope it
 * decodes to. A raw envelope is stored as a member of its decision's pack,
 * never as an object of its own.
 */
export const bulkRawPackMember = async (
  members: Uint8Array,
  raw: BulkDecisionRecord["raw"],
): Promise<FramedCorpusMember> => {
  const { frame, contentHash } = await bulkRawMemberFrame(members, raw.member);
  return {
    kind: RAW_PACK_MEMBER_KIND,
    contentHash,
    bytes: frame,
    sha256: raw.member.sha256,
  };
};
