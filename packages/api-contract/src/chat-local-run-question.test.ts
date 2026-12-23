import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import {
  canSubmitLocalRunAnswers,
  chatLocalRunAnswersRefusal,
  type ChatLocalRunQuestion,
  EMPTY_LOCAL_RUN_QUESTION_DRAFT,
  leavesQuestionsUnanswered,
  localRunAnswersOf,
  localRunAnswersOfReply,
  localRunPickedAnswers,
  localRunPickedOptionsOf,
  type LocalRunQuestionDraft,
  localRunQuestionPauseOf,
  localRunQuestionSendWait,
  toggleLocalRunOption,
  unsentOwnWords,
} from "./chat-local-run-question";
import { CHAT_SEND_WAIT } from "./chat-send-intent";
import {
  DESKTOP_RUNNER_ANSWER_LIMITS,
  DESKTOP_RUNNER_MAX_INPUT_TEXT_LENGTH,
} from "./desktop-runner-answers";

const governingLaw = {
  id: "law",
  header: "Governing law",
  prompt: "Which law governs the lease?",
  options: [
    { label: "Czech", description: "Czech Civil Code" },
    { label: "Slovak", description: "Slovak Civil Code" },
  ],
  allowsFreeText: false,
  multiSelect: false,
  secret: false,
} as const satisfies ChatLocalRunQuestion;
const signatories = {
  id: "parties",
  header: "Signatories",
  prompt: "Who signs?",
  options: [
    { label: "Lessor", description: "" },
    { label: "Lessee", description: "" },
  ],
  allowsFreeText: true,
  multiSelect: true,
  secret: false,
} as const satisfies ChatLocalRunQuestion;
const passphrase = {
  id: "passphrase",
  header: "Passphrase",
  prompt: "The archive passphrase?",
  options: [],
  allowsFreeText: true,
  multiSelect: false,
  secret: true,
} as const satisfies ChatLocalRunQuestion;
const questions = [governingLaw, signatories, passphrase];

const questionInterrupt = (metadataQuestions: unknown) => ({
  id: "00000000-0000-7000-8000-0000000000a1",
  reason: "user_input",
  metadata: {
    kind: "question",
    toolName: "request_user_input",
    questions: metadataQuestions,
  },
});

describe("words left in a question card that closed", () => {
  const typed = (text: string): LocalRunQuestionDraft => ({
    ...EMPTY_LOCAL_RUN_QUESTION_DRAFT,
    text,
    ownWords: true,
  });

  test("are kept one question per line, in the order asked", () => {
    expect(
      unsentOwnWords([governingLaw, signatories], {
        parties: typed(" The guarantor signs too. "),
        law: typed("Polish law"),
      }),
    ).toBe("Polish law\nThe guarantor signs too.");
  });

  test("never include a secret, a blank or a picked option", () => {
    expect(
      unsentOwnWords(questions, {
        law: { ...EMPTY_LOCAL_RUN_QUESTION_DRAFT, picked: ["Czech"] },
        parties: typed("  "),
        passphrase: typed("synthetic passphrase"),
      }),
    ).toBe("");
  });
});

describe("a local run's question pause", () => {
  test("is read from the turn's user-input interrupt", () => {
    expect(
      localRunQuestionPauseOf([
        {
          id: "approval-1",
          reason: "tool_call",
          metadata: { kind: "approval", toolName: "command_execution" },
        },
        questionInterrupt(structuredClone(questions)),
      ]),
    ).toEqual({
      interruptId: "00000000-0000-7000-8000-0000000000a1",
      questions,
    });
  });

  test("is absent without a question, or with questions an answer cannot be checked against", () => {
    const cases: [string, Parameters<typeof localRunQuestionPauseOf>[0]][] = [
      ["no interrupts", []],
      [
        "an approval",
        [{ id: "a", reason: "tool_call", metadata: { kind: "approval" } }],
      ],
      ["no questions", [questionInterrupt([])]],
      ["a malformed question", [questionInterrupt([{ id: "law" }])]],
      [
        "questions without a multiple-choice flag",
        [
          questionInterrupt([
            Object.fromEntries(
              Object.entries(governingLaw).filter(
                ([key]) => key !== "multiSelect",
              ),
            ),
          ]),
        ],
      ],
    ];
    for (const [name, interrupts] of cases) {
      expect({ name, pause: localRunQuestionPauseOf(interrupts) }).toEqual({
        name,
        pause: null,
      });
    }
  });
});

describe("answers to a local run's question", () => {
  const drafts = (
    entries: Record<string, Partial<LocalRunQuestionDraft>>,
  ): Record<string, LocalRunQuestionDraft> =>
    Object.fromEntries(
      Object.entries(entries).map(([id, draft]) => [
        id,
        { ...EMPTY_LOCAL_RUN_QUESTION_DRAFT, ...draft },
      ]),
    );

  test("a single choice keeps one option; a multiple choice keeps each picked", () => {
    let law = EMPTY_LOCAL_RUN_QUESTION_DRAFT;
    law = toggleLocalRunOption(governingLaw, law, "Czech");
    law = toggleLocalRunOption(governingLaw, law, "Slovak");
    expect(law.picked).toEqual(["Slovak"]);
    let parties = EMPTY_LOCAL_RUN_QUESTION_DRAFT;
    parties = toggleLocalRunOption(signatories, parties, "Lessor");
    parties = toggleLocalRunOption(signatories, parties, "Lessee");
    expect(parties.picked).toEqual(["Lessor", "Lessee"]);
    expect(toggleLocalRunOption(signatories, parties, "Lessor").picked).toEqual(
      ["Lessee"],
    );
  });

  test("are keyed by question id: the options picked, or the member's own words", () => {
    expect(
      localRunAnswersOf(
        questions,
        drafts({
          law: { picked: ["Czech"] },
          parties: {
            picked: ["Lessor"],
            text: "  Guarantor  ",
            ownWords: true,
          },
          passphrase: { text: " open sesame " },
        }),
      ),
    ).toEqual({
      law: ["Czech"],
      parties: ["Guarantor"],
      // A secret is sent exactly as typed.
      passphrase: [" open sesame "],
    });
  });

  test("blank words and nothing picked are no answer", () => {
    expect(
      localRunAnswersOf(
        questions,
        drafts({ parties: { text: "   ", ownWords: true } }),
      ),
    ).toEqual({ law: [], parties: [], passphrase: [] });
  });

  test("own words count only where the question takes them", () => {
    expect(
      localRunAnswersOf(
        [governingLaw],
        drafts({
          law: { picked: ["Czech"], text: "Austrian", ownWords: true },
        }),
      ),
    ).toEqual({ law: ["Czech"] });
  });

  test("an answer past the length the server reads is not offered", () => {
    const answers = (text: string) =>
      drafts({
        law: { picked: ["Czech"] },
        parties: { picked: ["Lessor", "Lessee"] },
        passphrase: { text },
      });
    expect(
      canSubmitLocalRunAnswers(
        questions,
        answers("x".repeat(DESKTOP_RUNNER_ANSWER_LIMITS.maxAnswerLength)),
      ),
    ).toBe(true);
    expect(
      canSubmitLocalRunAnswers(
        questions,
        answers("x".repeat(DESKTOP_RUNNER_ANSWER_LIMITS.maxAnswerLength + 1)),
      ),
    ).toBe(false);
  });

  test("are offered for sending exactly when they answer every question as the server's rule accepts", () => {
    const cases: Record<string, LocalRunQuestionDraft>[] = [
      {},
      drafts({ law: { picked: ["Czech"] } }),
      drafts({
        law: { picked: ["Czech"] },
        parties: { picked: ["Lessor", "Lessee"] },
        passphrase: { text: "x" },
      }),
      drafts({
        law: { picked: ["Czech"] },
        parties: { text: "Guarantor", ownWords: true },
        passphrase: { text: " " },
      }),
    ];
    const verdicts = cases.map((entry) => {
      const answers = localRunAnswersOf(questions, entry);
      return {
        offered: canSubmitLocalRunAnswers(questions, entry),
        accepted: chatLocalRunAnswersRefusal(questions, answers) === null,
        complete: !leavesQuestionsUnanswered(answers),
      };
    });
    for (const { accepted, complete, offered } of verdicts) {
      expect(offered).toBe(accepted && complete);
    }
    expect(verdicts.map(({ offered }) => offered)).toEqual([
      false,
      false,
      true,
      false,
    ]);
  });
});

describe("a message sent while a local run asks", () => {
  const openChoice = { ...governingLaw, allowsFreeText: true } as const;
  const asIs = (text: string) => ({ sent: text, read: text });

  test("takes from the card the options picked, never typed words", () => {
    const typed = { ownWords: true, picked: ["Lessor"], text: "open sesame" };
    const asked = [governingLaw, signatories, passphrase];
    expect(
      localRunPickedOptionsOf(asked, {
        law: { ...EMPTY_LOCAL_RUN_QUESTION_DRAFT, picked: ["Czech"] },
        parties: typed,
        [passphrase.id]: typed,
      }),
    ).toEqual({ law: ["Czech"] });
    // Not even the options of a question that asks for a secret.
    expect(
      localRunPickedOptionsOf([{ ...governingLaw, secret: true }], {
        law: { ...EMPTY_LOCAL_RUN_QUESTION_DRAFT, picked: ["Czech"] },
      }),
    ).toEqual({});
  });

  test("answers one open question only", () => {
    const { optionsOnly, question, questionSet, secretQuestion } =
      CHAT_SEND_WAIT;
    for (const [asked, wait] of [
      [[signatories], question],
      [[openChoice], question],
      [[governingLaw], optionsOnly],
      [[signatories, openChoice], questionSet],
      [[passphrase], secretQuestion],
      [[signatories, passphrase], secretQuestion],
      [[], questionSet],
    ] as const) {
      expect(localRunQuestionSendWait(asked)).toBe(wait);
      const answers = localRunAnswersOfReply(asked, undefined, "The lessor");
      expect(answers !== null).toBe(wait === question);
      if (answers !== null) {
        expect(chatLocalRunAnswersRefusal(asked, answers)).toBeNull();
      }
    }
  });

  test("keeps the options picked on the card, in what the question takes", () => {
    expect(
      localRunAnswersOfReply(
        [signatories],
        { parties: ["Lessor"] },
        "and a guarantor",
      ),
    ).toEqual({ parties: ["Lessor", "and a guarantor"] });
    expect(
      localRunAnswersOfReply(
        [openChoice],
        { law: ["Czech"] },
        "but not for the annex",
      ),
    ).toEqual({ law: ["Czech\nbut not for the annex"] });
  });

  test("to several questions follows the options picked, every other question left unanswered", () => {
    const asked = [signatories, openChoice];
    const words = "and a guarantor";
    const answers =
      localRunPickedAnswers(
        asked,
        localRunPickedOptionsOf(asked, {
          parties: { picked: ["Lessor"], ownWords: true, text: words },
          law: { ...EMPTY_LOCAL_RUN_QUESTION_DRAFT, picked: ["Czech"] },
        }),
        asIs(words),
      ) ?? panic("The run takes the message");
    // Words typed on the card are never sent for the member.
    expect(answers).toEqual({ parties: [], law: ["Czech"] });
    expect(leavesQuestionsUnanswered(answers)).toBe(true);
    expect(chatLocalRunAnswersRefusal(asked, answers)).toBeNull();
    expect(localRunPickedAnswers(asked, undefined, asIs(words))).toEqual({
      parties: [],
      law: [],
    });
    // Left out by mistake, a question is still refused; so is a card's own
    // Submit with one open.
    expect(
      chatLocalRunAnswersRefusal(asked, { law: ["Czech"] }),
    ).not.toBeNull();
    expect(
      canSubmitLocalRunAnswers(asked, {
        law: { ...EMPTY_LOCAL_RUN_QUESTION_DRAFT, picked: ["Czech"] },
      }),
    ).toBe(false);
  });

  test("to several questions answers none when the run would not take the message", () => {
    const longest = "a".repeat(DESKTOP_RUNNER_MAX_INPUT_TEXT_LENGTH);
    const pick = { law: ["Czech"] };
    expect(localRunPickedAnswers([openChoice], pick, asIs(longest))).toEqual({
      law: ["Czech"],
    });
    // Too long as its request carries it, or as the API reads it.
    const longer = `${longest}a`;
    for (const message of [
      { sent: longer, read: "a" },
      { sent: "a", read: longer },
    ]) {
      expect(localRunPickedAnswers([openChoice], pick, message)).toBeNull();
    }
  });

  test("is no answer past the length the run takes", () => {
    expect(
      localRunAnswersOfReply(
        [openChoice],
        undefined,
        "a".repeat(DESKTOP_RUNNER_ANSWER_LIMITS.maxAnswerLength + 1),
      ),
    ).toBeNull();
  });
});
