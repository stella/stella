import { panic } from "better-result";

import type { ReviewDiffSegment } from "@stll/ui/review-diff-text";

import type { VersionDiffSegment } from "@/components/versions/version-list";

const WORDS_BEFORE = 3;
const WORDS_AFTER = 3;
/** Two edits this close are one change: "30 dnů" to "14 dnů" keeps its word. */
const WORDS_BETWEEN = 2;
const ELLIPSIS = "…";

const TYPES = { same: "equal", del: "delete", ins: "insert" } as const;

const words = (text: string) => text.trim().split(/\s+/u).filter(Boolean);

const firstWords = (text: string, count: number) => {
  const all = words(text);
  const lead = /^\s/u.test(text) ? " " : "";
  return all.length <= count
    ? text.trimEnd()
    : `${lead}${all.slice(0, count).join(" ")} ${ELLIPSIS}`;
};

const lastWords = (text: string, count: number) => {
  const all = words(text);
  const trail = /\s$/u.test(text) ? " " : "";
  return all.length <= count
    ? text.trimStart()
    : `${ELLIPSIS} ${all.slice(-count).join(" ")}${trail}`;
};

type Run = Extract<VersionDiffSegment, { kind: "changed" }>["runs"][number];

/** "2 000 000", "2.000.000" and "0,05" are one number, not several words. */
const NUMBER_TAIL = /^(?:[ \u00a0\u202f]\d{3}(?!\d)|[.,]\d+)+/u;
const NUMBER_HEAD =
  /(?<!\d)\d(?:\d|[.,](?=\d)|[ \u00a0\u202f](?=\d{3}(?!\d)))*[.,]$/u;
const SPACED_HEAD = /(?<!\d)\d{1,3}(?:[ \u00a0\u202f]\d{3})*[ \u00a0\u202f]$/u;

/** The digits before an edit that belong to the number the edit continues. */
const numberHead = (text: string, edits: readonly Run[]) => {
  if (edits.every((edit) => /^\d/u.test(edit.text))) {
    const head = NUMBER_HEAD.exec(text)?.[0];
    if (head !== undefined) {
      return head;
    }
  }
  return edits.every((edit) => /^\d{3}(?!\d)/u.test(edit.text))
    ? SPACED_HEAD.exec(text)?.[0]
    : undefined;
};

/** Gives an edit inside a number the whole number, before and after. */
const withWholeNumbers = (runs: readonly Run[]): Run[] => {
  const whole = runs.map((run) => ({ ...run }));
  for (const [index, run] of whole.entries()) {
    if (run.kind !== "same") {
      continue;
    }
    const edits = (from: number, step: 1 | -1) => {
      const found: Run[] = [];
      for (let at = from; ; at += step) {
        const edit = at < 0 ? undefined : whole.at(at);
        if (at >= whole.length || edit === undefined || edit.kind === "same") {
          return found;
        }
        found.push(edit);
      }
    };
    const before = edits(index - 1, -1);
    const tail = NUMBER_TAIL.exec(run.text)?.[0];
    if (
      tail !== undefined &&
      before.length === 2 &&
      before.every(({ text }) => /\d$/u.test(text))
    ) {
      for (const edit of before) {
        edit.text += tail;
      }
      run.text = run.text.slice(tail.length);
    }
    const after = edits(index + 1, 1);
    const head = after.length === 2 ? numberHead(run.text, after) : undefined;
    if (head !== undefined) {
      for (const edit of after) {
        edit.text = head + edit.text;
      }
      run.text = run.text.slice(0, -head.length);
    }
  }
  return whole;
};

/** Keeps the marked words free of outer spaces and apart from each other. */
const spaced = (change: readonly ReviewDiffSegment[]): ReviewDiffSegment[] => {
  const result: ReviewDiffSegment[] = [];
  const space = () => {
    const last = result.at(-1);
    if (last !== undefined && !/\s$/u.test(last.text)) {
      result.push({ type: "equal", text: " " });
    }
  };
  for (const segment of change) {
    if (segment.type === "equal") {
      result.push(segment);
      continue;
    }
    const text = segment.text.trim();
    if (text === "") {
      result.push({ type: "equal", text: segment.text });
      continue;
    }
    const last = result.at(-1);
    if (/^\s/u.test(segment.text) || (last && last.type !== "equal")) {
      space();
    }
    result.push({ type: segment.type, text });
    if (/\s$/u.test(segment.text)) {
      result.push({ type: "equal", text: " " });
    }
  }
  return result;
};

/** The edits of one paragraph, each with a few words around it. */
const changesInParagraph = (
  paragraph: readonly Run[],
): ReviewDiffSegment[][] => {
  const runs = withWholeNumbers(paragraph);
  const changes: ReviewDiffSegment[][] = [];
  let open: ReviewDiffSegment[] | null = null;
  for (const [index, run] of runs.entries()) {
    if (run.kind !== "same") {
      if (open === null) {
        const before = runs.at(index - 1);
        open =
          index > 0 && before?.kind === "same"
            ? [{ type: "equal", text: lastWords(before.text, WORDS_BEFORE) }]
            : [];
        changes.push(open);
      }
      open.push({ type: TYPES[run.kind], text: run.text });
      continue;
    }
    if (open === null) {
      continue;
    }
    const isLast = index === runs.length - 1;
    if (!isLast && words(run.text).length <= WORDS_BETWEEN) {
      open.push({ type: "equal", text: run.text });
      continue;
    }
    open.push({ type: "equal", text: firstWords(run.text, WORDS_AFTER) });
    open = null;
  }
  return changes.map(spaced);
};

/** One edit, under the clause heading it stands below where that is certain. */
export type VersionChange = {
  heading: string | null;
  segments: readonly ReviewDiffSegment[];
};

const HEADING_MAX_LENGTH = 80;

/**
 * A short line with no sentence ending. Only the line right above an edit
 * counts: further up, a heading may belong to another clause, and naming the
 * wrong clause is worse than naming none.
 */
const isHeading = (line: string) =>
  line.length <= HEADING_MAX_LENGTH &&
  /\p{L}/u.test(line) &&
  !/[.,;:!?…]$/u.test(line);

const lines = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

/** A new or removed passage that brings its own heading shows it as one. */
const wholePassage = (
  type: "insert" | "delete",
  text: string,
  above: string | null,
): VersionChange => {
  const [first, ...rest] = lines(text);
  return first !== undefined && rest.length > 0 && isHeading(first)
    ? { heading: first, segments: [{ type, text: rest.join(" ") }] }
    : { heading: above, segments: [{ type, text }] };
};

/** What a version changed, in the document's own words and order. */
export const versionChanges = (
  segments: readonly VersionDiffSegment[],
): VersionChange[] => {
  let above: string | null = null;
  return segments.flatMap((segment): VersionChange[] => {
    const heading = above;
    above = null;
    switch (segment.kind) {
      case "changed":
        return changesInParagraph(segment.runs).map((change) => ({
          heading,
          segments: change,
        }));
      case "added":
        return [wholePassage("insert", segment.text, heading)];
      case "removed":
        return [wholePassage("delete", segment.text, heading)];
      case "unchanged": {
        const last = lines(segment.text).at(-1);
        above = last !== undefined && isHeading(last) ? last : null;
        return [];
      }
      case "gap":
        return [];
      default:
        segment satisfies never;
        return panic("Unhandled diff segment");
    }
  });
};
