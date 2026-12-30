import { describe, expect, test } from "bun:test";

import { versionChanges } from "@/components/chat/version-change.logic";
import { toSafeId } from "@/lib/safe-id";

type Question = { document?: string; version?: number };

/** A chat of one message for each question, named by its place. */
const chatOf = (questions: readonly Question[]) =>
  questions.map(({ document = "lease", version }, index) => ({
    id: `q${index}`,
    metadata:
      version === undefined
        ? {}
        : {
            askedOnVersion: {
              entityId: toSafeId<"entity">(document),
              fieldId: toSafeId<"field">(`${document}-file-${version}`),
              versionId: toSafeId<"entityVersion">(`${document}-v${version}`),
              versionNumber: version,
            },
          },
  }));

describe("where a chat goes on with another version", () => {
  test.each<{ name: string; questions: Question[]; lines: [string, number][] }>(
    [
      {
        name: "nothing at the first question, nor while the version stays",
        questions: [{ version: 2 }, { version: 2 }],
        lines: [],
      },
      {
        name: "at the first question on each newer version",
        questions: [
          { version: 1 },
          { version: 2 },
          { version: 2 },
          { version: 4 },
        ],
        lines: [
          ["q1", 2],
          ["q3", 4],
        ],
      },
      {
        name: "at a question asked on an earlier version, and back again",
        questions: [{ version: 3 }, { version: 1 }, { version: 3 }],
        lines: [
          ["q1", 1],
          ["q2", 3],
        ],
      },
      {
        name: "no guess at a question that stores no version",
        questions: [{}, { version: 2 }, {}, { version: 3 }],
        lines: [["q3", 3]],
      },
      {
        name: "nothing between two documents",
        questions: [{ version: 1 }, { document: "annex", version: 2 }],
        lines: [],
      },
    ],
  )("$name", ({ questions, lines }) => {
    expect([...versionChanges(chatOf(questions))]).toEqual(lines);
  });
});
