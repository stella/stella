import { describe, expect, test } from "bun:test";

import { askUserOutputRefusal, type AskUserQuestion } from "./chat-ask-user";
import {
  askUserAnswersOf,
  type AskUserDraft,
  askUserDraftsFromOutput,
  askUserOutputOf,
  askUserOutputOfReply,
  EMPTY_ASK_USER_DRAFT,
  initialAskUserDrafts,
  pickAllAskUserOptions,
  pickAskUserOption,
  unsentAskUserWords,
} from "./chat-ask-user-draft";

const documents = {
  question: "Which documents should I read?",
  reason: "Only picked documents are read.",
  options: ["Lease A", "Lease B", "NDA C"],
  selection: "multiple",
} as const satisfies AskUserQuestion;
const side = {
  question: "Which side are you on?",
  reason: "Sets the tiers.",
  options: ["Landlord", "Tenant"],
} as const satisfies AskUserQuestion;
const deadline = {
  question: "When is the deadline?",
  reason: "Sets the schedule.",
} as const satisfies AskUserQuestion;

const draft = (entries: Partial<AskUserDraft>): AskUserDraft => ({
  ...EMPTY_ASK_USER_DRAFT,
  ...entries,
});

describe("ask-user answers", () => {
  test("toggles options of a multiple-choice question and replaces a single choice", () => {
    let picked = EMPTY_ASK_USER_DRAFT;
    picked = pickAskUserOption(documents, picked, "NDA C");
    picked = pickAskUserOption(documents, picked, "Lease A");
    picked = pickAskUserOption(documents, picked, "Lease B");
    picked = pickAskUserOption(documents, picked, "Lease B");
    expect(picked.picked).toEqual(["NDA C", "Lease A"]);

    let chosen = pickAskUserOption(side, EMPTY_ASK_USER_DRAFT, "Landlord");
    chosen = pickAskUserOption(side, chosen, "Tenant");
    chosen = pickAskUserOption(side, chosen, "Tenant");
    expect(chosen.picked).toEqual(["Tenant"]);

    expect(pickAllAskUserOptions(documents, picked).picked).toEqual(
      documents.options,
    );
  });

  test("gives one answer per question, ticked options in offered order", () => {
    expect(
      askUserAnswersOf([documents, side, deadline], {
        0: draft({ picked: ["NDA C", "Lease A"] }),
        1: draft({ picked: ["Tenant"] }),
        2: draft({ text: "End of May" }),
      }),
    ).toEqual([
      { question: documents.question, selected: ["Lease A", "NDA C"] },
      { question: side.question, answer: "Tenant" },
      { question: deadline.question, answer: "End of May" },
    ]);
    // The user's own words replace the ticked options.
    expect(
      askUserAnswersOf([documents], {
        0: draft({ picked: ["Lease A"], ownWords: true, text: "All leases" }),
      }),
    ).toEqual([{ question: documents.question, answer: "All leases" }]);
  });

  test("gives no answers until every question has one", () => {
    const answered = {
      0: draft({ picked: ["Lease A"] }),
      1: draft({ picked: ["Tenant"] }),
      2: draft({ text: "May" }),
    };
    expect(askUserAnswersOf([documents, side, deadline], answered)).not.toBe(
      null,
    );
    for (const unanswered of [
      { ...answered, 0: draft({}) },
      { ...answered, 1: draft({}) },
      { ...answered, 2: draft({ text: "  " }) },
      { ...answered, 0: draft({ picked: ["Lease A"], ownWords: true }) },
    ]) {
      expect(askUserAnswersOf([documents, side, deadline], unanswered)).toBe(
        null,
      );
    }
  });
});

describe("ask-user drafts", () => {
  test("opens at each question's default", () => {
    expect(
      initialAskUserDrafts([
        { ...side, default: "Tenant" },
        { ...side, default: "Neither" },
        { ...deadline, default: "Today" },
        documents,
      ]),
    ).toEqual({
      0: draft({ picked: ["Tenant"] }),
      1: draft({ ownWords: true, text: "Neither" }),
      2: draft({ text: "Today" }),
    });
  });

  test("Edit answers reopens stored answers, including ones stored before selections", () => {
    expect(
      askUserDraftsFromOutput([documents, side, side, deadline], {
        answers: [
          { question: documents.question, selected: ["Lease B", "NDA C"] },
          { question: side.question, answer: "Tenant" },
          { question: side.question, answer: "Both, jointly" },
          { question: deadline.question, answer: "" },
        ],
      }),
    ).toEqual({
      0: draft({ picked: ["Lease B", "NDA C"] }),
      1: draft({ picked: ["Tenant"] }),
      2: draft({ ownWords: true, text: "Both, jointly" }),
      3: EMPTY_ASK_USER_DRAFT,
    });
    // Free text stored on a multiple-choice question opens in its own words.
    expect(
      askUserDraftsFromOutput([documents], {
        answers: [{ question: documents.question, answer: "Every lease" }],
      }),
    ).toEqual({ 0: draft({ ownWords: true, text: "Every lease" }) });
  });
});

describe("words left in an ask-user card that closed", () => {
  const typed = (text: string) => draft({ ownWords: true, text });

  test("keep each question with its words, in the order asked", () => {
    expect(
      unsentAskUserWords(
        [documents, side, deadline],
        {
          2: draft({ text: " End of May " }),
          1: draft({ picked: ["Tenant"] }),
          0: typed("All leases"),
        },
        {},
      ),
    ).toBe(
      `${documents.question}\nAll leases\n\n${deadline.question}\nEnd of May`,
    );
  });

  test("leave out blanks, picked options and what the card opened with", () => {
    const questions = [documents, side, { ...deadline, default: "Today" }];
    const opened = initialAskUserDrafts(questions);
    expect(unsentAskUserWords(questions, opened, opened)).toBe("");
    expect(
      unsentAskUserWords(
        questions,
        { ...opened, 0: typed("  "), 1: draft({ picked: ["Tenant"] }) },
        opened,
      ),
    ).toBe("");
    // A default the user changed is theirs.
    expect(
      unsentAskUserWords(questions, { 2: draft({ text: "Friday" }) }, opened),
    ).toBe(`${deadline.question}\nFriday`);
  });
});

describe("a message that answers the card", () => {
  const words = "Tenant, by Friday";

  test("is the only question's own answer", () => {
    const output = askUserOutputOfReply([side], undefined, words);
    expect(output).toEqual({
      answers: [{ question: side.question, answer: words }],
    });
    expect(askUserOutputRefusal([side], output)).toBeNull();
  });

  test("goes beside the options picked on the only question", () => {
    const output = askUserOutputOfReply(
      [documents],
      { 0: draft({ picked: ["NDA C"] }) },
      words,
    );
    expect(output).toEqual({
      answers: [{ question: documents.question, selected: ["NDA C"] }],
      reply: words,
    });
    expect(askUserOutputRefusal([documents], output)).toBeNull();
  });

  test("answers several questions once, as the reply to the card, with only what the user picked", () => {
    const questions = [documents, { ...side, default: "Landlord" }, deadline];
    // The default nobody touched and the words left in the card are no choice.
    const output = askUserOutputOfReply(
      questions,
      {
        ...initialAskUserDrafts(questions),
        0: draft({ picked: ["Lease A"] }),
        2: draft({ text: "typed here, never sent" }),
      },
      words,
    );
    expect(output).toEqual({
      answers: [{ question: documents.question, selected: ["Lease A"] }],
      reply: words,
    });
    expect(askUserOutputRefusal(questions, output)).toBeNull();
    expect(askUserOutputOfReply(questions, undefined, words)).toEqual({
      answers: [],
      reply: words,
    });
  });

  test("keeps the exact-selection rule and the questions' order beside a reply", () => {
    const questions = [documents, side];
    expect(
      askUserOutputRefusal(questions, {
        answers: [{ question: documents.question, selected: ["Lease D"] }],
        reply: words,
      }),
    ).not.toBeNull();
    expect(
      askUserOutputRefusal(questions, {
        answers: [
          { question: side.question, answer: "Tenant" },
          { question: documents.question, selected: ["NDA C"] },
        ],
        reply: words,
      }),
    ).not.toBeNull();
    // Without a reply every question still needs its answer.
    expect(
      askUserOutputRefusal(questions, {
        answers: [{ question: documents.question, selected: ["NDA C"] }],
      }),
    ).not.toBeNull();
  });

  test("Edit answers opens on what was picked and sends the reply again", () => {
    const questions = [documents, { ...side, default: "Landlord" }];
    const output = {
      answers: [{ question: documents.question, selected: ["NDA C"] }],
      reply: words,
    };
    const opened = askUserDraftsFromOutput(questions, output);
    // The default is not offered as if the user had answered with it.
    expect(opened[1]).toEqual(EMPTY_ASK_USER_DRAFT);
    expect(askUserOutputOf(questions, opened, words)).toEqual(output);
    expect(askUserOutputOf(questions, opened, " ")).toBeNull();
  });
});
