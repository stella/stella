import { describe, expect, test } from "bun:test";

import { versionStarts } from "@/components/chat/version-change.logic";
import { toSafeId } from "@/lib/safe-id";

type Question = {
  document?: string;
  version?: number;
  shownAs?: "current" | "earlier";
  /** The earlier version its answer read. */
  answeredFrom?: number;
};

const askedOn = ({ document = "lease", shownAs, version }: Question) =>
  version === undefined
    ? {}
    : {
        askedOnVersion: {
          entityId: toSafeId<"entity">(document),
          fieldId: toSafeId<"field">(`${document}-file-${version}`),
          versionId: toSafeId<"entityVersion">(`${document}-v${version}`),
          versionNumber: version,
          ...(shownAs === undefined ? {} : { shownAs }),
        },
      };

/** A chat of these questions, each with its answer, named by its place. */
const chatOf = (questions: readonly Question[]) =>
  questions.flatMap((question, index) => [
    { id: `q${index}`, role: "user" as const, metadata: askedOn(question) },
    {
      id: `a${index}`,
      role: "assistant" as const,
      metadata:
        question.answeredFrom === undefined
          ? {}
          : { answeredFromVersion: question.answeredFrom },
    },
  ]);

const current = (version: number, document = "lease"): Question => ({
  document,
  shownAs: "current",
  version,
});
const earlier = (version: number, answeredFrom?: number): Question => ({
  shownAs: "earlier",
  version,
  ...(answeredFrom === undefined ? {} : { answeredFrom }),
});

describe("the versions a chat goes by", () => {
  test.each<{ name: string; questions: Question[]; lines: [string, number][] }>(
    [
      {
        name: "no line while the version stays",
        questions: [current(2), current(2)],
        lines: [],
      },
      {
        name: "a line at each version, the first one too",
        questions: [current(1), current(2), current(2), current(4)],
        lines: [
          ["q0", 1],
          ["q1", 2],
          ["q3", 4],
        ],
      },
      {
        name: "an earlier version that was read, and back again",
        questions: [current(3), earlier(1, 1), current(3)],
        lines: [
          ["q0", 3],
          ["q1", 1],
          ["q2", 3],
        ],
      },
      {
        name: "no line for an earlier version the answer did not get",
        questions: [current(3), earlier(1), current(3)],
        lines: [],
      },
      {
        name: "the answer to a later question speaks for that one alone",
        questions: [current(3), earlier(1), earlier(1, 1)],
        lines: [
          ["q0", 3],
          ["q2", 1],
        ],
      },
      {
        name: "no guess at a question that does not say",
        questions: [{}, current(2), { version: 1 }, {}, current(3)],
        lines: [
          ["q1", 2],
          ["q4", 3],
        ],
      },
      {
        name: "nothing between two documents",
        questions: [current(1), current(2, "annex")],
        lines: [],
      },
    ],
  )("$name", ({ questions, lines }) => {
    expect(
      [...versionStarts(chatOf(questions))].map(([id, { versionNumber }]) => [
        id,
        versionNumber,
      ]),
    ).toEqual(lines);
  });
});
