import { panic } from "better-result";

/** One replacement pair shown in the fix panel. */
export type FixPair = {
  from: string;
  to: string;
};

/** What the fix panel shows, as `dictation_fix_get_state` answers. */
export type FixRequest = {
  /** The words selected in the app the speaker works in. */
  selection: string | null;
  /** Without a selection: the last dictation as typed. */
  lastText: string | null;
  /** Whether the dictation exceeded the 400-word cap and only the first part is shown. */
  lastTextTruncated: boolean;
};

/** Changes found in an edited dictation, as `dictation_fix_diff` answers. */
export type FixDiff = {
  pairs: FixPair[];
  tooLongRun: boolean;
  tooLarge: boolean;
  unrememberable: boolean;
};

/** Why words cannot be a fix; mirrors `Refusal` in `dictation_learned.rs`. */
const FIX_REFUSALS = [
  "empty",
  "lineBreak",
  "tooLong",
  "tooManyWords",
  "same",
  "punctuation",
  "conflict",
  "tooManyFixes",
] as const;

export type FixRefusal = (typeof FIX_REFUSALS)[number];

/** What `dictation_fix_save` answers; mirrors `FixSaved`. */
type FixSaved =
  | { status: "saved" }
  | { reason: FixRefusal; status: "refused" }
  | { status: "notSaved" };

/** What `dictation_fix_save_many` answers; mirrors `FixManySaved`. */
type FixManySaved =
  | { status: "saved" }
  | { index: number; reason: FixRefusal; status: "refused" }
  | { status: "notSaved" };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const isFixPair = (value: unknown): value is FixPair =>
  isRecord(value) &&
  typeof value["from"] === "string" &&
  typeof value["to"] === "string";

export const isFixRequest = (value: unknown): value is FixRequest =>
  isRecord(value) &&
  (value["selection"] === null || typeof value["selection"] === "string") &&
  (value["lastText"] === null || typeof value["lastText"] === "string") &&
  typeof value["lastTextTruncated"] === "boolean";

export const isFixDiff = (value: unknown): value is FixDiff =>
  isRecord(value) &&
  Array.isArray(value["pairs"]) &&
  value["pairs"].every(isFixPair) &&
  typeof value["tooLongRun"] === "boolean" &&
  typeof value["tooLarge"] === "boolean" &&
  typeof value["unrememberable"] === "boolean";

const isFixRefusal = (value: unknown): value is FixRefusal =>
  FIX_REFUSALS.some((refusal) => refusal === value);

export const isFixSaved = (value: unknown): value is FixSaved => {
  if (!isRecord(value)) {
    return false;
  }
  switch (value["status"]) {
    case "saved":
    case "notSaved":
      return true;
    case "refused":
      return isFixRefusal(value["reason"]);
    default:
      return false;
  }
};

export const isFixManySaved = (value: unknown): value is FixManySaved => {
  if (!isRecord(value)) {
    return false;
  }
  switch (value["status"]) {
    case "saved":
    case "notSaved":
      return true;
    case "refused":
      return (
        typeof value["index"] === "number" &&
        Number.isInteger(value["index"]) &&
        value["index"] >= 0 &&
        isFixRefusal(value["reason"])
      );
    default:
      return false;
  }
};

/** Stable key for one replacement pair so dismissed rows stay dismissed unless edited. */
export const pairKey = (pair: FixPair) => `${pair.from}\u0000${pair.to}`;

const firstCodePoint = (text: string) => {
  const code = text.codePointAt(0);
  return code === undefined ? "" : String.fromCodePoint(code);
};

const lowercaseInitial = (text: string): string | null => {
  const head = firstCodePoint(text);
  if (head === "") {
    return null;
  }
  const lower = head.toLowerCase();
  if (lower === head || firstCodePoint(lower) !== lower) {
    return null;
  }
  return `${lower}${text.slice(head.length)}`;
};

/** Whether `upper` is `lower` with only its first letter capitalised; mirrors Rust `is_initial_capital_of`. */
export const isInitialCapitalOf = (upper: string, lower: string): boolean => {
  if (upper === lower || upper.length === 0 || lower.length === 0) {
    return false;
  }
  const upperHead = firstCodePoint(upper);
  const lowerHead = firstCodePoint(lower);
  return (
    upper.slice(upperHead.length) === lower.slice(lowerHead.length) &&
    lowerHead === lowerHead.toLowerCase() &&
    upperHead !== lowerHead &&
    upperHead.toLowerCase() === lowerHead
  );
};

/**
 * Dismissal identity matching native `is_initial_capital_variant`: pairs that
 * differ on both sides only in their initial capital share one lowercase key,
 * while one-sided case changes and different words keep distinct keys.
 */
export const dismissalKey = (pair: FixPair): string => {
  const lowerFrom = lowercaseInitial(pair.from);
  const lowerTo = lowercaseInitial(pair.to);
  if (lowerFrom !== null && lowerTo !== null) {
    return `${lowerFrom}\u0000${lowerTo}`;
  }
  return pairKey(pair);
};

export type PanelMode = "loading" | "selection" | "lastDictation" | "nothing";

export type PanelEditState = {
  edited: string;
  from: string;
  mode: PanelMode;
  original: string | null;
  selection: string | null;
  to: string;
};

/** Whether the speaker has typed edits in the panel that a refresh must keep. */
export const hasUnsavedEdits = ({
  edited,
  from,
  mode,
  original,
  selection,
  to,
}: PanelEditState): boolean => {
  switch (mode) {
    case "loading":
      return false;
    case "lastDictation":
      return original !== null && edited !== original;
    case "selection":
      return selection !== null && to !== selection;
    case "nothing":
      return from !== "" || to !== "";
    default:
      mode satisfies never;
      return panic("Unhandled dictation fix panel mode");
  }
};
