import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import { leavesQuestionsUnanswered } from "./chat-local-run-question";
import {
  answerRunTarget,
  approvalModeWithin,
  CHAT_LOCAL_RUN_DEFAULT_MAX_APPROVALS,
  chatCloudRunTarget,
  chatLocalRunAnswersRefusal,
  type ChatLocalRunQuestion,
  chatLocalRunQuestionSchema,
  chatLocalRunQuestionsSchema,
  type ChatRunTarget,
  isApprovalModeWithin,
} from "./chat-run-target";
import {
  DESKTOP_RUNNER_ANSWER_LIMITS,
  DESKTOP_RUNNER_APPROVAL_MODES,
  DESKTOP_RUNNER_DEFAULT_APPROVAL_MODE,
  desktopRunnerQuestionAnswersSchema,
} from "./desktop-runner";

const tone: ChatLocalRunQuestion = {
  id: "tone",
  header: "Tone",
  prompt: "Formal or friendly?",
  options: [
    { label: "Formal", description: "For the court" },
    { label: "Friendly", description: "For the client" },
  ],
  allowsFreeText: false,
  multiSelect: false,
  secret: false,
};
const parties: ChatLocalRunQuestion = {
  id: "parties",
  header: "Parties",
  prompt: "Which parties sign?",
  options: [
    { label: "Lessor", description: "" },
    { label: "Lessee", description: "" },
  ],
  allowsFreeText: false,
  multiSelect: true,
  secret: false,
};
const passphrase: ChatLocalRunQuestion = {
  id: "passphrase",
  header: "Passphrase",
  prompt: "The archive passphrase?",
  options: [],
  allowsFreeText: true,
  multiSelect: false,
  secret: true,
};
const questions = [tone, parties, passphrase];

describe("local run question answers", () => {
  test("answer every question asked, options by label, several only where allowed, free text where allowed", () => {
    expect(
      chatLocalRunAnswersRefusal(questions, {
        tone: ["Formal"],
        parties: ["Lessor", "Lessee"],
        passphrase: ["open sesame"],
      }),
    ).toBeNull();
  });

  test("are refused when they leave a question out, invent an option, pick several of a single choice or answer one never asked", () => {
    const answered = {
      tone: ["Formal"],
      parties: ["Lessor"],
      passphrase: ["x"],
    };
    const cases: [string, Record<string, string[]>, string][] = [
      [
        "left out",
        { tone: ["Formal"], parties: ["Lessor"] },
        "Question passphrase has no answer.",
      ],
      [
        "invented option",
        { ...answered, tone: ["Casual"] },
        "Question tone takes one of its options.",
      ],
      [
        "several of a single choice",
        { ...answered, tone: ["Formal", "Friendly"] },
        "Question tone takes one answer.",
      ],
      [
        "never asked",
        { ...answered, venue: ["Brno"] },
        "Question venue was not asked.",
      ],
    ];
    for (const [name, answers, refusal] of cases) {
      expect({
        name,
        refusal: chatLocalRunAnswersRefusal(questions, answers),
      }).toEqual({ name, refusal });
    }
  });

  test("may leave a question unanswered on purpose, with an empty list", () => {
    const partial = {
      tone: [],
      parties: ["Lessor"],
      passphrase: ["x"],
    };
    expect(chatLocalRunAnswersRefusal(questions, partial)).toBeNull();
    expect(leavesQuestionsUnanswered(partial)).toBe(true);
    expect(leavesQuestionsUnanswered({ ...partial, tone: ["Formal"] })).toBe(
      false,
    );
  });

  test("a question id that names an object property is still unanswered", () => {
    const inherited: ChatLocalRunQuestion = { ...passphrase, id: "toString" };
    expect(chatLocalRunAnswersRefusal([inherited], {})).toBe(
      "Question toString has no answer.",
    );
  });

  test("read back the questions a chunk carries", () => {
    // As the chunk carries them: plain data, not the typed values.
    const carried: unknown = structuredClone(questions);
    const read: unknown = v.parse(v.array(chatLocalRunQuestionSchema), carried);
    expect(read).toEqual(questions);
    expect(v.is(chatLocalRunQuestionSchema, { id: "tone" })).toBe(false);
    const withoutChoice = Object.fromEntries(
      Object.entries(tone).filter(([key]) => key !== "multiSelect"),
    );
    expect(v.is(chatLocalRunQuestionSchema, withoutChoice)).toBe(false);
  });

  test("a pause asks only what one answer can carry back", () => {
    const { maxQuestions, maxQuestionIdLength } = DESKTOP_RUNNER_ANSWER_LIMITS;
    const asking = (ids: readonly string[]) =>
      ids.map((id) => ({ ...passphrase, id }));
    const answering = (ids: readonly string[]) =>
      Object.fromEntries(ids.map((id) => [id, ["open sesame"]]));
    const numbered = (count: number) =>
      Array.from({ length: count }, (_, index) => `q${String(index)}`);
    const longest = "q".repeat(maxQuestionIdLength);
    // Every pause the schema takes is answerable within the answer's limits.
    for (const ids of [numbered(maxQuestions), [longest], ["toString"]]) {
      expect(v.is(chatLocalRunQuestionsSchema, asking(ids))).toBe(true);
      expect(v.is(desktopRunnerQuestionAnswersSchema, answering(ids))).toBe(
        true,
      );
      expect(chatLocalRunAnswersRefusal(asking(ids), answering(ids))).toBe(
        null,
      );
    }
    for (const ids of [
      numbered(maxQuestions + 1),
      [`${longest}q`],
      [""],
      // One answer per id: two questions under one id could not differ.
      ["tone", "law", "tone"],
      // Answers are a record, which drops these keys: no answer could name them.
      ["__proto__"],
      ["prototype"],
      ["constructor"],
    ]) {
      expect(v.is(chatLocalRunQuestionsSchema, asking(ids))).toBe(false);
    }
  });

  test("a question with no options must take free text", () => {
    expect(v.is(chatLocalRunQuestionsSchema, [passphrase])).toBe(true);
    expect(
      v.is(chatLocalRunQuestionsSchema, [
        { ...passphrase, allowsFreeText: false },
      ]),
    ).toBe(false);
  });
});

describe("where an answer to a turn that waits goes", () => {
  const computer = {
    kind: "local",
    harness: "codex",
    model: "model",
    approvals: "full_auto",
    reasoningEffort: null,
  } as const satisfies ChatRunTarget;

  test("the lowest of the turn's level, the one last sent, the one picked now and the ceiling", () => {
    const limits = [undefined, ...DESKTOP_RUNNER_APPROVAL_MODES];
    for (const ran of DESKTOP_RUNNER_APPROVAL_MODES) {
      for (const level of limits) {
        for (const ceiling of limits) {
          for (const lastSent of limits) {
            const { kind, approvals } = answerRunTarget({
              turn: chatCloudRunTarget(ran),
              lastSent,
              picked:
                level === undefined ? computer : chatCloudRunTarget(level),
              ceiling,
            });
            expect(kind).toBe("cloud");
            // A ceiling not read yet is the lowest one.
            const given = [ran, level, lastSent, ceiling ?? "ask"].filter(
              (mode) => mode !== undefined,
            );
            expect(given).toContain(approvals);
            expect(
              given.every((mode) => isApprovalModeWithin(approvals, mode)),
            ).toBe(true);
          }
        }
      }
    }
  });

  test("a turn whose level on stella is not known goes on at the default, or the lower one of its thread's computer", () => {
    for (const [turn, approvals] of [
      [undefined, "ask"],
      [{ ...computer, approvals: "plan" }, "plan"],
      [{ ...computer, approvals: "ask" }, "ask"],
      [{ ...computer, approvals: "auto" }, "ask"],
      [computer, "ask"],
    ] as const) {
      expect(
        answerRunTarget({
          turn,
          picked: chatCloudRunTarget("full_auto"),
          ceiling: "full_auto",
        }),
      ).toEqual({ kind: "cloud", approvals });
    }
  });
});

describe("an organization's ceiling on local run approvals", () => {
  test("orders the modes plan, ask, auto, full auto, and the default ceiling allows every mode", () => {
    const allowed = (ceiling: (typeof DESKTOP_RUNNER_APPROVAL_MODES)[number]) =>
      DESKTOP_RUNNER_APPROVAL_MODES.filter((mode) =>
        isApprovalModeWithin(mode, ceiling),
      );
    expect(allowed("ask")).toEqual(["plan", "ask"]);
    expect(allowed("auto")).toEqual(["plan", "ask", "auto"]);
    expect(allowed("full_auto")).toEqual(["plan", "ask", "auto", "full_auto"]);
    expect(allowed(CHAT_LOCAL_RUN_DEFAULT_MAX_APPROVALS)).toEqual([
      ...DESKTOP_RUNNER_APPROVAL_MODES,
    ]);
  });

  test("a mode within the ceiling is kept, one above it falls to the highest allowed mode the computer offers", () => {
    for (const mode of DESKTOP_RUNNER_APPROVAL_MODES) {
      for (const ceiling of DESKTOP_RUNNER_APPROVAL_MODES) {
        const chosen = approvalModeWithin({ mode, ceiling });
        expect(isApprovalModeWithin(chosen, ceiling)).toBe(true);
        expect(chosen).toBe(
          isApprovalModeWithin(mode, ceiling) ? mode : ceiling,
        );
      }
    }
    // A computer without the in-between mode falls back past it.
    expect(
      approvalModeWithin({
        mode: "full_auto",
        ceiling: "auto",
        offered: ["ask", "full_auto"],
      }),
    ).toBe(DESKTOP_RUNNER_DEFAULT_APPROVAL_MODE);
    expect(
      approvalModeWithin({
        mode: "full_auto",
        ceiling: "auto",
        offered: ["ask", "auto", "full_auto"],
      }),
    ).toBe("auto");
  });
});
