import { DECISION_WORK_MANIFESTATIONS_MAX } from "@/api/lib/case-law/decision-work";

/** Independent expectation for one group, counting withheld rows only for the size bound. */
export const fixtureWorkVersionIds = <Id extends string | number>(
  rows: readonly { id: Id; language: string }[],
  withheld = 0,
): Id[] => {
  if (rows.length + withheld > DECISION_WORK_MANIFESTATIONS_MAX) {
    return [];
  }
  const byLanguage = Map.groupBy(rows, ({ language }) =>
    language.toLowerCase().replaceAll("_", "-"),
  );
  return [...byLanguage].flatMap(([language, group]) =>
    language.trim() !== "" && group.length === 1
      ? group.map(({ id }) => id)
      : [],
  );
};
