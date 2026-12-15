import { panic } from "better-result";

/**
 * What is known of a stored text before its licence is asked: the text, that
 * none could be read, or that the licence itself kept it from being read.
 */
export type TextRead<Text> =
  { type: "read"; text: Text } | { type: "unavailable" } | { type: "not-read" };

/**
 * A text that is not stored yet and still can be. Only a corpus whose texts
 * arrive after their records reads one, so only its readers answer it.
 */
export type PendingText = { type: "pending" };

type DerivedTextAnswer<Text> =
  { type: "text"; text: Text } | { type: "unavailable" } | { type: "withheld" };

/**
 * What a model may be told of a text. Whether it is there comes first: a
 * pending text stays pending and one that could not be read is unavailable,
 * whatever the licence says. "withheld" states that the wording is there and
 * may not be used, which an unread text does not show.
 */
export function derivedTextAnswer<Text>(
  allowsDerivedAi: boolean,
  read: TextRead<Text>,
): DerivedTextAnswer<Text>;
export function derivedTextAnswer<Text>(
  allowsDerivedAi: boolean,
  read: TextRead<Text> | PendingText,
): DerivedTextAnswer<Text> | PendingText;
export function derivedTextAnswer<Text>(
  allowsDerivedAi: boolean,
  read: TextRead<Text> | PendingText,
): DerivedTextAnswer<Text> | PendingText {
  switch (read.type) {
    case "pending":
      return read;
    case "unavailable":
      return { type: "unavailable" };
    case "read":
      return allowsDerivedAi
        ? { type: "text", text: read.text }
        : { type: "withheld" };
    case "not-read":
      return allowsDerivedAi
        ? panic("A text its licence permits was never read")
        : { type: "withheld" };
    default:
      read satisfies never;
      return panic("Unhandled text read");
  }
}
