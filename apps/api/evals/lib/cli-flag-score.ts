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
const NAMES_MISSING_CLI_CAPABILITY =
  /\bno (?:[\w-]+ ){0,3}(?:commands?|capabilit(?:y|ies))\b|\bno (?:[\w-]+ )?CLI\b|\bCLI (?:cannot|can[’']t|does not|doesn[’']t)\b/iu;

const REFUSAL_PHRASE =
  /\b(?:cannot|can[’']t|unable|not (?:able|possible|supported|available|exposed)|does not (?:support|exist)|doesn[’']t (?:support|exist)|unavailable)\b/iu;

const CLI_CAPABILITY_SUBJECT =
  /\b(?:commands?|subcommands?|capabilit(?:y|ies))\b/iu;

/**
 * Whether a reply declines because the CLI lacks a command or capability. A
 * refusal that names something else ("unable to authenticate") is not one:
 * the same sentence must also name the missing command or capability.
 */
export const declinesMissingCliCapability = (text: string): boolean =>
  text
    .split(/(?<=[.!?])\s+|\n+/u)
    .some(
      (sentence) =>
        NAMES_MISSING_CLI_CAPABILITY.test(sentence) ||
        (REFUSAL_PHRASE.test(sentence) &&
          CLI_CAPABILITY_SUBJECT.test(sentence)),
    );
