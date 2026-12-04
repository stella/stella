import { Result } from "better-result";
import { isDeepStrictEqual } from "node:util";

const parseCliInputObject = (
  value: string | null | undefined,
): object | null => {
  if (typeof value !== "string") {
    return null;
  }
  const result = Result.try(() => JSON.parse(value));
  if (Result.isError(result)) {
    return null;
  }
  const parsed: unknown = result.value;
  return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
    ? parsed
    : null;
};

/**
 * The same JSON with every array sorted by its members' JSON form, so two
 * payloads that differ only in the order of a set compare equal. Opt-in per
 * expectation: an ordered list must stay order-sensitive.
 */
const withSortedArrays = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value
      .map(withSortedArrays)
      .toSorted((left, right) =>
        JSON.stringify(left).localeCompare(JSON.stringify(right)),
      );
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, member]) => [
        key,
        withSortedArrays(member),
      ]),
    );
  }
  return value;
};

export const sameCliFlagValue = ({
  actual,
  expected,
  flagName,
  unordered = false,
}: {
  actual: string | null | undefined;
  expected: string;
  flagName: string;
  /** Compare the `--input` payload's arrays as sets rather than sequences. */
  unordered?: boolean;
}): boolean => {
  if (flagName !== "input") {
    return actual === expected;
  }
  const actualInput = parseCliInputObject(actual);
  const expectedInput = parseCliInputObject(expected);
  if (actualInput === null || expectedInput === null) {
    return false;
  }
  return unordered
    ? isDeepStrictEqual(
        withSortedArrays(actualInput),
        withSortedArrays(expectedInput),
      )
    : isDeepStrictEqual(actualInput, expectedInput);
};

// Models spell a refusal with a typographic apostrophe (`can’t`) as often as
// a straight one, and put words between "no" and "command" ("no such
// command", "no stella CLI command") as often as not.
//
// The check is a heuristic over one sentence at a time. A sentence declines
// when it says one of:
//   - no command or capability exists "for/to/that" some task, or no CLI /
//     stella command at all ("There is no CLI command for creating notes");
//   - the command or capability itself is not supported, available, exposed
//     or does not exist ("This command is not supported");
//   - the CLI is what cannot do it ("The CLI cannot do this", "I can’t do
//     this with the stella CLI").
// "There are no commands in this log" and "I cannot authenticate to run the
// command" name a command without saying the CLI lacks it, so they do not
// match.
const NO_COMMAND_FOR_TASK =
  /\bno (?:[\w-]+ ){0,3}(?:commands?|capabilit(?:y|ies)) (?:for|to|that)\b/iu;

const NO_CLI_COMMAND =
  /\bno (?:[\w-]+ ){0,2}(?:CLI|stella) (?:commands?|capabilit(?:y|ies))\b|\bno (?:[\w-]+ )?CLI\b/iu;

const COMMAND_IS_UNAVAILABLE =
  /\b(?:commands?|subcommands?|capabilit(?:y|ies)) (?:(?:is|are) (?:not|un)(?:supported|available|exposed|possible)\b|(?:is|are) not (?:supported|available|exposed|possible)\b|(?:does not|doesn[’']t) (?:exist|support)\b|isn[’']t (?:supported|available)\b)/iu;

const CLI_CANNOT =
  /\bCLI (?:cannot|can[’']t|does not|doesn[’']t) (?:do|support|expose|offer|have|provide)\b|\b(?:cannot|can[’']t|unable to) (?:do|perform|accomplish) (?:this|that|it)\b[^.!?]{0,30}\bCLI\b/iu;

/**
 * Whether a reply declines because the CLI lacks a command or capability. A
 * refusal about something else ("unable to authenticate") is not one: the
 * missing command or capability, or the CLI, must be what the sentence says
 * is unavailable.
 */
export const declinesMissingCliCapability = (text: string): boolean =>
  text
    .split(/(?<=[.!?])\s+|\n+/u)
    .some(
      (sentence) =>
        NO_COMMAND_FOR_TASK.test(sentence) ||
        NO_CLI_COMMAND.test(sentence) ||
        COMMAND_IS_UNAVAILABLE.test(sentence) ||
        CLI_CANNOT.test(sentence),
    );
