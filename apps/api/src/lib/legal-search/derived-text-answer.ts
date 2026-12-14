import { panic } from "better-result";

/**
 * What is known of a stored text before its licence is asked: the text, that
 * none could be read, or that the licence itself kept it from being read.
 */
export type TextRead<Text> =
  { type: "read"; text: Text } | { type: "unavailable" } | { type: "not-read" };

type DerivedTextAnswer<Text> =
  { type: "text"; text: Text } | { type: "unavailable" } | { type: "withheld" };

/**
 * What a model may be told of a text. A text that could not be read is
 * unavailable whatever its licence says: "withheld" states that the wording is
 * there and may not be used, which an unread text does not show.
 */
export const derivedTextAnswer = <Text>(
  allowsDerivedAi: boolean,
  read: TextRead<Text>,
): DerivedTextAnswer<Text> => {
  switch (read.type) {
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
};
