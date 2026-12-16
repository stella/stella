import { panic } from "better-result";

import type { CorpusTransfer } from "@/api/lib/legal-search/corpus-pack-batch";

type PackedTransfer = Extract<CorpusTransfer, { layout: "packs" }>;

/**
 * The object writer of a packed transfer whose test denies no address: a
 * packed batch writes objects only for a decision refused at its pack members.
 */
export const refuseObjectWrites: PackedTransfer["writeObjects"] = () =>
  panic("No address is denied here, so nothing is stored as an object");
