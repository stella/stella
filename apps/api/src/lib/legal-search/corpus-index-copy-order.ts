import { panic } from "better-result";

/**
 * Which of a decision's copies the index alone can accept.
 *
 * Readers take the copy Postgres names as applied
 * (`corpus-index-revision-clause.ts`). This is the rule a reader without that
 * name would follow, stated over nothing but the fields every passage stores:
 *
 * 1. A copy is complete when the index holds as many distinct passages of its
 *    revision as each passage says the copy has. The engine can deliver a
 *    passage twice, so passages are counted by id, never by hit.
 * 2. Among complete copies the highest epoch wins: the epoch moves whenever
 *    the content does, and back again counts as a move.
 * 3. Copies of one epoch hold one content, so any of them answers correctly;
 *    the highest revision is taken to make every reader take the same one.
 *
 * An erasure leaves nothing in the index to see it by, so the epoch it took
 * comes from Postgres: no copy at or below it is accepted, however late it
 * was published. A decision that came back has a higher epoch.
 */

/** What a passage stores about the copy it belongs to. */
export type CorpusCopyPassage = {
  document_id: string;
  chunk_id: string;
  projection_revision: string;
  epoch: number;
  passage_count: number;
};

type AcceptedCorpusCopyOptions = {
  /** Passages of one decision, of any of its copies, in any order. */
  passages: readonly CorpusCopyPassage[];
  /** The epoch of the decision's last erasure, or null where it had none. */
  erasedAtEpoch: number | null;
};

type CorpusCopy = { revision: string; epoch: number };

const isLaterCopy = (copy: CorpusCopy, than: CorpusCopy): boolean =>
  copy.epoch === than.epoch
    ? copy.revision > than.revision
    : copy.epoch > than.epoch;

/** The revision of the copy to accept, or null where none is acceptable. */
export const acceptedCorpusCopy = ({
  passages,
  erasedAtEpoch,
}: AcceptedCorpusCopyOptions): string | null => {
  const copies = new Map<
    string,
    { epoch: number; passageCount: number; chunkIds: Set<string> }
  >();
  for (const passage of passages) {
    if (passage.document_id !== passages.at(0)?.document_id) {
      return panic("Copies of two decisions have no common order");
    }
    const copy = copies.get(passage.projection_revision) ?? {
      epoch: passage.epoch,
      passageCount: passage.passage_count,
      chunkIds: new Set(),
    };
    if (
      copy.epoch !== passage.epoch ||
      copy.passageCount !== passage.passage_count
    ) {
      return panic(
        `Passages of copy ${passage.projection_revision} disagree about it`,
      );
    }
    copy.chunkIds.add(passage.chunk_id);
    copies.set(passage.projection_revision, copy);
  }
  let accepted: CorpusCopy | null = null;
  for (const [revision, { epoch, passageCount, chunkIds }] of copies) {
    const copy = { revision, epoch };
    if (
      chunkIds.size === passageCount &&
      (erasedAtEpoch === null || epoch > erasedAtEpoch) &&
      (accepted === null || isLaterCopy(copy, accepted))
    ) {
      accepted = copy;
    }
  }
  return accepted?.revision ?? null;
};
