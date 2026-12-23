/**
 * How text a coding agent wrote reads on an approval: every character that
 * draws nothing, reorders what is around it or passes for a plain space is
 * spelled out (`\u{202e}`), and a backslash that would read as such a
 * spelling is doubled, so no two texts come out the same.
 */

/** What a joiner may stand between: letters, marks and emoji beyond ASCII. */
const JOINED = String.raw`(?![\0-\x7F\p{Default_Ignorable_Code_Point}])[\p{L}\p{M}\p{Extended_Pictographic}\p{Emoji_Modifier}]`;
/** Some scripts and emoji are written with joiners; elsewhere one is unseen. */
const STRAY_JOINER = String.raw`(?<!${JOINED})[\u200C\u200D]|[\u200C\u200D](?!${JOINED})`;
const UNSEEN = String.raw`(?:${STRAY_JOINER}|(?![ \u200C\u200D])[\p{Cc}\p{Cf}\p{Cs}\p{Z}\u2800\p{Default_Ignorable_Code_Point}])`;

const UNSEEN_CHARACTERS = new RegExp(UNSEEN, "gu");
const AMBIGUOUS_BACKSLASHES = new RegExp(
  String.raw`\\+(?=u\{|${UNSEEN})`,
  "gu",
);

/** A name on one line: a path, a tool, a rule, a field. */
export const spelledOutName = (name: string): string =>
  name
    .replaceAll(AMBIGUOUS_BACKSLASHES, (run) => `${run}${run}`)
    .replaceAll(
      UNSEEN_CHARACTERS,
      (found) => `\\u{${(found.codePointAt(0) ?? 0).toString(16)}}`,
    );

/** A text of any length: its own lines and tabs are drawn, the rest spelled. */
export const spelledOutText = (text: string): string =>
  text
    .split(/(\r\n|[\n\t])/u)
    .map((part, index) => (index % 2 === 1 ? part : spelledOutName(part)))
    .join("");

/** What a call was given, with every text and name in it spelled out. */
export const spelledOutValue = (value: unknown): unknown => {
  if (typeof value === "string") {
    return spelledOutText(value);
  }
  if (Array.isArray(value)) {
    return value.map(spelledOutValue);
  }
  return typeof value === "object" && value !== null
    ? Object.fromEntries(
        Object.entries(value).map(([name, entry]: [string, unknown]) => [
          spelledOutName(name),
          spelledOutValue(entry),
        ]),
      )
    : value;
};
