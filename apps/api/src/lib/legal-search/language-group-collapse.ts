import { corpusSearchGroupToken } from "@/api/lib/legal-search/corpus-search-cursor";

/**
 * Fold every language version of one decision into a single search unit.
 * `workKeyOf` names the work a candidate is a version of, or null for one
 * that stands alone (`workGroupKeySql`): never the raw language group key,
 * which also groups distinct decisions of one docket.
 *
 * Candidates arrive best-first, so the first one seen for a group is the
 * group's best-scoring member: it keeps its own score and stands for the
 * group. Later members are folded into it and never emitted. Because the
 * representative is the highest-ranked member and the scan replays the same
 * engine order from offset 0 on every page, the same member represents the
 * group on every page, which is what keeps the keyset cursor stable.
 */
export type LanguageGroupCollapse<TCandidate extends { id: string }> = {
  /** Candidates that stand for their group, in input order. */
  representatives: TCandidate[];
  /** Folded candidate id → the id of the representative it folded into. */
  foldedInto: Map<string, string>;
  /** Stable identity for every representative, including ungrouped documents. */
  groupTokenById: Map<string, string>;
};

/**
 * The token a search unit is excluded by: its work, or, for a decision that
 * stands alone, the decision itself.
 */
export const workGroupToken = (id: string, workKey: string | null): string =>
  corpusSearchGroupToken(
    workKey === null ? `document:${id}` : `language:${workKey}`,
  );

export const collapseByLanguageGroup = <TCandidate extends { id: string }>(
  candidates: readonly TCandidate[],
  workKeyOf: (candidateId: string) => string | null,
): LanguageGroupCollapse<TCandidate> => {
  const representativeByGroup = new Map<string, string>();
  const representatives: TCandidate[] = [];
  const foldedInto = new Map<string, string>();
  const groupTokenById = new Map<string, string>();

  for (const candidate of candidates) {
    const groupKey = workKeyOf(candidate.id);
    if (groupKey === null) {
      representatives.push(candidate);
      groupTokenById.set(candidate.id, workGroupToken(candidate.id, null));
      continue;
    }
    const representative = representativeByGroup.get(groupKey);
    if (representative === undefined) {
      representativeByGroup.set(groupKey, candidate.id);
      groupTokenById.set(candidate.id, workGroupToken(candidate.id, groupKey));
      representatives.push(candidate);
      continue;
    }
    foldedInto.set(candidate.id, representative);
  }

  return { representatives, foldedInto, groupTokenById };
};
