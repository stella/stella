import type { ReviewDiffSegment } from "@stll/ui/review-diff-text";

import type { VersionDiffSegment } from "@/components/versions/version-list";
import type { versionChangesOptions } from "@/lib/workspaces/queries/entity-versions";

type VersionChangesQuery = ReturnType<typeof versionChangesOptions>;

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
export const changesInParagraph = (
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

export type VersionChanges = Awaited<
  ReturnType<NonNullable<VersionChangesQuery["queryFn"]>>
>["changes"];
export type VersionChangeSection = VersionChanges["sections"][number];

const LONG_PARAGRAPH_CHARS = 700;

/** A paragraph with its edits; of a very long one, only the words around them. */
export const paragraphSegments = (
  runs: readonly Run[],
): ReviewDiffSegment[] => {
  const length = runs.reduce((sum, { text }) => sum + text.length, 0);
  return length > LONG_PARAGRAPH_CHARS
    ? changesInParagraph(runs).flatMap((change, index) =>
        index === 0
          ? change
          : [{ type: "equal" as const, text: " " }, ...change],
      )
    : spaced(
        withWholeNumbers(runs).map(({ kind, text }) => ({
          type: TYPES[kind],
          text,
        })),
      );
};

/** The telling edit of a clause, in a few words. */
export const excerptSegments = (runs: readonly Run[]): ReviewDiffSegment[] =>
  changesInParagraph(runs).slice(0, 1).flat();

const CLAUSES_AT_A_GLANCE = 3;
/** What a reader looks for first. */
const WEIGHT = {
  clause: 3,
  figure: 2,
  wording: 1,
  minor: 0,
} as const satisfies Record<VersionChangeSection["kind"], number>;

/** The few clauses a closed version shows, still in document order. Headers and
 *  notes always stand beside them: the count of clauses leaves them out. */
export const clausesAtAGlance = (
  sections: readonly VersionChangeSection[],
): VersionChangeSection[] => {
  const first = new Set(
    sections
      .filter(({ area }) => area === "body")
      .toSorted((a, b) => WEIGHT[b.kind] - WEIGHT[a.kind] || b.edits - a.edits)
      .slice(0, CLAUSES_AT_A_GLANCE),
  );
  return sections.filter(
    (section) => section.area !== "body" || first.has(section),
  );
};

const RUN_FROM = 3;

/** What stands in one row of the list: a clause, or a run of neighbours that
 *  were all added or all removed, such as a schedule. */
export type ClauseRow =
  | { type: "clause"; section: VersionChangeSection }
  | {
      type: "run";
      status: "added" | "removed";
      sections: readonly [VersionChangeSection, ...VersionChangeSection[]];
    };

export const clauseRows = (
  sections: readonly VersionChangeSection[],
): ClauseRow[] => {
  const rows: ClauseRow[] = [];
  let at = 0;
  while (at < sections.length) {
    const first = sections[at];
    if (first === undefined) {
      break;
    }
    const { status } = first;
    let end = at + 1;
    while (
      sections[end]?.status === status &&
      sections[end]?.index === first.index + end - at
    ) {
      end += 1;
    }
    if ((status === "added" || status === "removed") && end - at >= RUN_FROM) {
      rows.push({
        type: "run",
        status,
        sections: [first, ...sections.slice(at + 1, end)],
      });
    } else {
      for (const section of sections.slice(at, end)) {
        rows.push({ type: "clause", section });
      }
    }
    at = end;
  }
  return rows;
};
