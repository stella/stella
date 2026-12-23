/** Where a clause ends: a comma, colon or semicolon, Latin or Arabic, with a
 *  space after it. A mark inside a number or a time ("1,000", "10:30") has
 *  none, and a no-break space keeps what it joins. */
const CLAUSE_END = /(?<=[,:;\u060C\u061B]) +/u;

/**
 * The clauses of a short text, in order and with their marks; joined by a
 * space they are the text again. A title is laid out clause by clause, so its
 * lines end where the sentence breaks.
 */
export const clausesOf = (text: string): string[] =>
  text.trim().split(CLAUSE_END);

/** The clauses for a list on the screen, each named by where it starts: two
 *  in one title may read the same. */
export const keyedClausesOf = (text: string) => {
  let start = 0;
  return clausesOf(text).map((clause) => {
    const key = start;
    start += clause.length + 1;
    return { clause, key };
  });
};
