import type { ComponentProps } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import type { AskUserAnswer } from "@stll/api-contract/chat-ask-user";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import type {
  AskUserInput,
  AskUserOutput,
  RegisteredChatUIToolCallPart,
} from "@/components/chat/chat-ui-tools";
import type { ChatAnswerDelivery } from "@/features/chat/chat-question-answers";

GlobalRegistrator.register({ url: "http://localhost:3000/chat" });

const { act, useSyncExternalStore } = await import("react");
const { cleanup, fireEvent, render, within } =
  await import("@testing-library/react");
// Each registration gets a new document, even in a repeated test run.
const screen = within(document.body);
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { default: messages } = await import("@/i18n/langs/en.json");
const { AskUserCard } = await import("@/components/chat/ask-user-card");
const { giveFocusToQuestions } = await import("@/hooks/chat-question-focus");
const { createShownQuestionAnswers } =
  await import("@/components/chat/chat-question-answers.test-fixtures");
const { askUserCardDrafts, createQuestionPicks } =
  await import("@/features/chat/chat-question-drafts");

afterEach(async () => {
  await act(async () => cleanup());
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

type AskUserPart = Extract<RegisteredChatUIToolCallPart, { name: "ask-user" }>;

const documents = {
  question: "Which documents should I read?",
  reason: "Only picked documents are read.",
  options: ["Lease A", "Lease B", "NDA C"],
  selection: "multiple",
} satisfies AskUserInput["questions"][number];
const side = {
  question: "Which side are you on?",
  reason: "Sets the tiers.",
  options: ["Landlord", "Tenant"],
} satisfies AskUserInput["questions"][number];
const input = {
  analysis: "The builder needs its sources.",
  questions: [documents, side],
} satisfies AskUserInput;

const pendingPart = (questions: AskUserInput["questions"]): AskUserPart => {
  const pending = { analysis: input.analysis, questions };
  return {
    arguments: JSON.stringify(pending),
    id: "tool-call-ask-user",
    input: pending,
    name: "ask-user",
    state: "input-complete",
    type: "tool-call",
  };
};

const answeredPart = (answers: AskUserAnswer[]): AskUserPart => ({
  ...pendingPart(input.questions),
  output: { answers },
  state: "complete",
});

const mountCard = (
  shown: AskUserPart,
  deliver: (
    progress: (status: "sending" | "held") => void,
  ) => Promise<ChatAnswerDelivery> = async () => await Promise.resolve("sent"),
  initialDrafts?: ComponentProps<typeof AskUserCard>["initialDrafts"],
) => {
  const answers = createShownQuestionAnswers();
  const send = async (
    attempt: "first" | "again",
    questionId: string,
    output: AskUserOutput,
  ) =>
    await answers.send({
      attempt,
      content: JSON.stringify(output),
      deliver,
      questionId,
      given: { type: "output", output },
    });
  const submitted: AskUserOutput[] = [];
  const rerun: AskUserOutput[] = [];
  const kept: string[] = [];
  const Card = (
    props: Pick<ComponentProps<typeof AskUserCard>, "isAwaitingUser" | "part">,
  ) => {
    const given = useSyncExternalStore(answers.subscribe, answers.read);
    return (
      <AskUserCard
        {...props}
        initialDrafts={initialDrafts}
        answer={given.get(props.part.id)}
        onEditAndRerun={async (id, output) => {
          rerun.push(output);
          return await send("again", id, output);
        }}
        onSubmit={async (id, output) => {
          submitted.push(output);
          return await send("first", id, output);
        }}
        onUnsentWords={(words) => {
          kept.push(words);
        }}
      />
    );
  };
  const tree = (part: AskUserPart, isAwaitingUser: boolean, card = 0) => (
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <Card isAwaitingUser={isAwaitingUser} key={card} part={part} />
      </FormattingProvider>
    </IntlProvider>
  );
  const view = render(tree(shown, true));
  /** The page shows the card's call as `part` from now on. */
  const show = async (part: AskUserPart, isAwaitingUser = true) => {
    await act(async () => {
      view.rerender(tree(part, isAwaitingUser));
    });
  };
  /** The member leaves the thread and comes back to it. */
  const comeBack = async (part: AskUserPart) => {
    await act(async () => {
      view.rerender(tree(part, true, 1));
    });
  };
  return { comeBack, kept, rerun, show, submitted, view };
};

const button = (name: string) => screen.getByRole("button", { name });
const submitButton = () => button(messages.chat.askUser.submit);
const selectedCount = (count: number) =>
  count === 1 ? "1 selected" : `${String(count)} selected`;

test("the card waits on the reader, by its questions, until it is answered", async () => {
  const { show, view } = mountCard(pendingPart(input.questions));
  const card = screen.getByRole("group", {
    name: [
      messages.chat.tool["ask-user"],
      documents.question,
      side.question,
    ].join(" "),
  });
  expect(card.dataset["awaitsReader"]).toBe("tool-call-ask-user");
  expect(card.tabIndex).toBe(-1);

  const closeChat = giveFocusToQuestions({
    content: view.container,
    showsQuestion: () => true,
  });
  await act(async () => {});
  expect(document.activeElement).toBe(card);
  closeChat();

  await show(
    answeredPart([
      { question: documents.question, selected: ["Lease A"] },
      { question: side.question, answer: "Tenant" },
    ]),
  );
  expect(card.dataset["awaitsReader"]).toBeUndefined();
  await show(pendingPart(input.questions), false);
  expect(document.querySelector("[data-awaits-reader]")).toBeNull();
});

describe("ask-user card multiple choice", () => {
  test("returning to the card keeps the latest choices after a deselection", async () => {
    const picks = createQuestionPicks({
      0: {
        picked: ["Lease A", "Lease B"],
        pickedBy: "user",
        text: "",
        ownWords: false,
      },
    });
    const part = pendingPart([documents]);
    const { comeBack } = mountCard(part, undefined, picks);
    expect(askUserCardDrafts.read(part.id)?.[0]?.picked).toEqual([
      "Lease A",
      "Lease B",
    ]);
    fireEvent.click(button("Lease B"));
    await comeBack(part);
    expect(askUserCardDrafts.read(part.id)?.[0]?.picked).toEqual(["Lease A"]);
  });

  test("toggles options, selects all and clears", () => {
    mountCard(pendingPart(input.questions));
    expect(
      screen.getAllByText(messages.chat.localRunQuestion.chooseSeveral),
    ).toHaveLength(1);
    expect(screen.getByText(selectedCount(0))).not.toBeNull();

    fireEvent.click(button("Lease B"));
    fireEvent.click(button("NDA C"));
    fireEvent.click(button("Lease B"));
    expect(button("Lease B").getAttribute("aria-pressed")).toBe("false");
    expect(button("NDA C").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText(selectedCount(1))).not.toBeNull();

    fireEvent.click(button(messages.common.selectAll));
    for (const option of documents.options) {
      expect(button(option).getAttribute("aria-pressed")).toBe("true");
    }
    expect(isDisabledControl(button(messages.common.selectAll))).toBe(true);

    fireEvent.click(button(messages.common.clearSelection));
    for (const option of documents.options) {
      expect(button(option).getAttribute("aria-pressed")).toBe("false");
    }
    expect(isDisabledControl(button(messages.common.clearSelection))).toBe(
      true,
    );
  });

  test("sends only once every question is answered, with the ticked options", () => {
    const { submitted } = mountCard(pendingPart(input.questions));
    expect(isDisabledControl(submitButton())).toBe(true);
    fireEvent.click(button("NDA C"));
    expect(isDisabledControl(submitButton())).toBe(true);
    fireEvent.click(button("Tenant"));
    expect(isDisabledControl(submitButton())).toBe(false);
    fireEvent.click(button("Lease A"));
    fireEvent.click(submitButton());

    expect(submitted).toEqual([
      {
        answers: [
          { question: documents.question, selected: ["Lease A", "NDA C"] },
          { question: side.question, answer: "Tenant" },
        ],
      },
    ]);
  });

  test("Enter on a ticked option sends the card", () => {
    const { submitted } = mountCard(pendingPart(input.questions));
    fireEvent.click(button("Tenant"));
    fireEvent.click(button("Lease B"));
    fireEvent.keyDown(button("Lease B"), { key: "Enter" });
    expect(submitted.at(0)?.answers.at(0)).toEqual({
      question: documents.question,
      selected: ["Lease B"],
    });
  });

  test("a single-choice question also needs an answer before sending", () => {
    const { submitted } = mountCard(
      pendingPart([{ question: "Anything else?", reason: "Scope." }]),
    );
    expect(isDisabledControl(submitButton())).toBe(true);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: " " } });
    expect(isDisabledControl(submitButton())).toBe(true);
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "No" },
    });
    fireEvent.click(submitButton());
    expect(submitted).toEqual([
      { answers: [{ question: "Anything else?", answer: "No" }] },
    ]);
  });

  test("renders many options as a checkbox list", () => {
    const options = Array.from(
      { length: 11 },
      (_, index) => `Contract ${String(index + 1)}`,
    );
    const { submitted } = mountCard(pendingPart([{ ...documents, options }]));
    expect(screen.getAllByRole("checkbox")).toHaveLength(options.length);
    fireEvent.click(screen.getByText("Contract 3"));
    fireEvent.click(screen.getByText("Contract 11"));
    fireEvent.click(submitButton());
    expect(submitted).toEqual([
      {
        answers: [
          {
            question: documents.question,
            selected: ["Contract 3", "Contract 11"],
          },
        ],
      },
    ]);
  });

  test("lists the ticked options once answered", () => {
    mountCard(
      answeredPart([
        { question: documents.question, selected: ["Lease A", "NDA C"] },
        { question: side.question, answer: "Tenant" },
      ]),
    );
    const ticked = screen.getByText("Lease A").closest("ul");
    expect(ticked).not.toBeNull();
    const items = ticked ? within(ticked).getAllByRole("listitem") : [];
    expect(items.map((item) => item.textContent)).toEqual(["Lease A", "NDA C"]);
    expect(screen.getByText("Tenant")).not.toBeNull();
    expect(screen.queryByRole("button", { name: "Lease A" })).toBeNull();
  });

  test("Edit answers re-ticks stored options", () => {
    const { rerun } = mountCard(
      answeredPart([
        { question: documents.question, selected: ["Lease A", "NDA C"] },
        { question: side.question, answer: "Tenant" },
      ]),
    );
    fireEvent.click(button(messages.chat.askUser.edit));
    expect(button("Lease A").getAttribute("aria-pressed")).toBe("true");
    expect(button("Lease B").getAttribute("aria-pressed")).toBe("false");
    expect(button("NDA C").getAttribute("aria-pressed")).toBe("true");
    expect(button("Tenant").getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(button("NDA C"));
    fireEvent.click(button(messages.chat.askUser.rerun));
    expect(rerun).toEqual([
      {
        answers: [
          { question: documents.question, selected: ["Lease A"] },
          { question: side.question, answer: "Tenant" },
        ],
      },
    ]);
  });

  test("Edit answers reopens answers stored before selections, blank ones too", () => {
    const { rerun } = mountCard(
      answeredPart([
        { question: documents.question, answer: "Every lease" },
        { question: side.question, answer: "" },
      ]),
    );
    expect(screen.getByText("Every lease")).not.toBeNull();
    expect(screen.getByText(messages.chat.askUser.noAnswer)).not.toBeNull();

    fireEvent.click(button(messages.chat.askUser.edit));
    const ownWords = screen.getByRole("textbox");
    expect(ownWords.getAttribute("value")).toBe("Every lease");
    expect(button("Landlord").getAttribute("aria-pressed")).toBe("false");
    expect(button("Tenant").getAttribute("aria-pressed")).toBe("false");
    expect(isDisabledControl(button(messages.chat.askUser.rerun))).toBe(true);
    fireEvent.click(button("Landlord"));
    fireEvent.click(button(messages.chat.askUser.rerun));
    expect(rerun).toEqual([
      {
        answers: [
          { question: documents.question, answer: "Every lease" },
          { question: side.question, answer: "Landlord" },
        ],
      },
    ]);
  });
});

describe("an answer that waits for the turn's other card", () => {
  const answered = answeredPart([
    { question: documents.question, selected: ["Lease B"] },
    { question: side.question, answer: "The guarantor" },
  ]);
  const answeredCard = async (status: "sending" | "held") => {
    const delivery = Promise.withResolvers<ChatAnswerDelivery>();
    const card = mountCard(pendingPart(input.questions), async (progress) => {
      progress(status);
      return await delivery.promise;
    });
    fireEvent.click(button("Lease B"));
    const [, own] = screen.getAllByRole("button", {
      name: messages.chat.askUser.custom,
    });
    fireEvent.click(own ?? panic("the card offers no own words"));
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "The guarantor" },
    });
    fireEvent.click(submitButton());
    // The page shows it answered at once; its turn waits on another card.
    await card.show(answered);
    return { ...card, delivery };
  };
  const edit = () =>
    screen.queryByRole("button", { name: messages.chat.askUser.edit });
  const waits = () => screen.queryByText(messages.chat.askUser.waitsForOthers);
  const check = (view: { container: HTMLElement }) =>
    view.container.querySelector(".text-success");

  test("shows as waiting, not as sent, until a request carried it", async () => {
    const { delivery, view } = await answeredCard("held");
    expect(waits()).not.toBeNull();
    expect(check(view)).toBeNull();
    // Nothing the server holds can be edited yet.
    expect(edit()).toBeNull();
    await act(async () => delivery.resolve("sent"));
    expect(waits()).toBeNull();
    expect(check(view)).not.toBeNull();
    expect(edit()).not.toBeNull();
  });

  test("gives its words back when the thread is left before it went", async () => {
    const { delivery, kept, view } = await answeredCard("held");
    // Reopened, where the card offers it, the answer is still unsent.
    const reopen = edit();
    if (reopen !== null) {
      fireEvent.click(reopen);
    }
    view.unmount();
    await act(async () => delivery.resolve("closed"));
    expect(kept).toEqual([`${side.question}\nThe guarantor`]);
  });

  test.each([{ status: "sending" }, { status: "held" }] as const)(
    "shows as $status, not as sent, to a member who left and came back",
    async ({ status }) => {
      const { comeBack, delivery, kept, show, view } =
        await answeredCard(status);
      await comeBack(answered);
      expect(check(view)).toBeNull();
      expect(edit()).toBeNull();
      // It did not go: the card asks again, and the words are kept once.
      await act(async () => delivery.resolve("not_sent"));
      await show(pendingPart(input.questions));
      expect(submitButton()).not.toBeNull();
      expect(kept).toEqual([`${side.question}\nThe guarantor`]);
    },
  );
});

describe("a card answered by a message", () => {
  const REPLY = "Skip the annexes";
  const repliedPart: AskUserPart = {
    ...pendingPart(input.questions),
    output: {
      answers: [{ index: 1, question: side.question, selected: ["Tenant"] }],
      reply: REPLY,
    },
    state: "complete",
  };

  test("offers what is picked to the message, until it closes", async () => {
    const { view } = mountCard(pendingPart(input.questions));
    fireEvent.click(button("NDA C"));
    expect(askUserCardDrafts.read("tool-call-ask-user")?.[0]?.picked).toEqual([
      "NDA C",
    ]);
    await act(async () => {
      view.unmount();
    });
    expect(askUserCardDrafts.read("tool-call-ask-user")).toBeUndefined();
  });

  test("shows the reply once, and no question as unanswered", () => {
    mountCard(repliedPart);
    expect(screen.getAllByText(REPLY)).toHaveLength(1);
    expect(screen.getByText("Tenant")).not.toBeNull();
    expect(screen.queryByText(messages.chat.askUser.noAnswer)).toBeNull();
  });

  test("Edit answers sends the edited reply with the options", async () => {
    const { kept, rerun } = mountCard(repliedPart);
    fireEvent.click(button(messages.chat.askUser.edit));
    fireEvent.change(screen.getByDisplayValue(REPLY), {
      target: { value: "Include the annexes" },
    });
    await act(async () => {
      fireEvent.click(button(messages.chat.askUser.rerun));
    });
    expect(rerun).toEqual([
      {
        answers: [{ index: 1, question: side.question, selected: ["Tenant"] }],
        reply: "Include the annexes",
      },
    ]);
    expect(kept).toEqual([]);
  });

  test("a reply edited but not sent is kept", async () => {
    const { kept, view } = mountCard(repliedPart);
    fireEvent.click(button(messages.chat.askUser.edit));
    fireEvent.change(screen.getByDisplayValue(REPLY), {
      target: { value: "Include the annexes" },
    });
    await act(async () => {
      view.unmount();
    });
    expect(kept).toEqual(["Include the annexes"]);
  });
});

describe("words left in an ask-user card that closed", () => {
  const deadline = {
    question: "When is the deadline?",
    reason: "Sets the schedule.",
    default: "End of May",
  } satisfies AskUserInput["questions"][number];
  const questions = [side, deadline];
  const KEPT = `${side.question}\nBoth, jointly`;

  /** Types own words for the first question; the second keeps its default. */
  const typeWords = () => {
    fireEvent.click(button(messages.chat.askUser.custom));
    const field = screen.getAllByRole("textbox").at(0) ?? panic("no field");
    fireEvent.change(field, { target: { value: " Both, jointly " } });
  };
  const send = async () => {
    await act(async () => {
      fireEvent.click(submitButton());
    });
  };
  const close = async (view: ReturnType<typeof mountCard>["view"]) => {
    await act(async () => {
      view.unmount();
    });
  };

  test("are kept with their question when the card goes, without the default", async () => {
    const { kept, view } = mountCard(pendingPart(questions));
    typeWords();
    expect(kept).toEqual([]);
    await close(view);
    expect(kept).toEqual([KEPT]);
  });

  test("are kept once when a later message withdrew the card", async () => {
    const { kept, show, view } = mountCard(pendingPart(questions));
    typeWords();
    await show(pendingPart(questions), false);
    expect(kept).toEqual([KEPT]);
    // The message was refused: the card is back, its words are not.
    await show(pendingPart(questions));
    await close(view);
    expect(kept).toEqual([KEPT]);
  });

  test("are kept when the card was answered elsewhere", async () => {
    const { kept, show } = mountCard(pendingPart(questions));
    typeWords();
    await show({
      ...pendingPart(questions),
      output: {
        answers: [
          { question: side.question, answer: "Tenant" },
          { question: deadline.question, answer: "June" },
        ],
      },
      state: "complete",
    });
    expect(kept).toEqual([KEPT]);
  });

  test("are not kept once sent", async () => {
    const { kept, submitted, view } = mountCard(pendingPart(questions));
    typeWords();
    await send();
    expect(submitted).toHaveLength(1);
    await close(view);
    expect(kept).toEqual([]);
  });

  test("stay in a card whose answers were refused, to send again", async () => {
    const { kept, submitted, view } = mountCard(
      pendingPart(questions),
      async () => await Promise.resolve("not_sent"),
    );
    typeWords();
    await send();
    expect(kept).toEqual([]);
    await send();
    expect(submitted).toHaveLength(2);
    expect(submitted.at(1)).toEqual(submitted.at(0));
    await close(view);
    expect(kept).toEqual([KEPT]);
  });

  test.each([{ told: "not_sent" }, { told: "closed" }] as const)(
    "are kept when the answer is told $told after the card is gone",
    async ({ told }) => {
      const refused = Promise.withResolvers<ChatAnswerDelivery>();
      const { kept, view } = mountCard(
        pendingPart(questions),
        async () => await refused.promise,
      );
      typeWords();
      await send();
      await close(view);
      expect(kept).toEqual([]);
      await act(async () => {
        refused.resolve(told);
        await refused.promise;
      });
      expect(kept).toEqual([KEPT]);
    },
  );

  const stored = [
    { question: documents.question, answer: "Every lease" },
    { question: side.question, answer: "Tenant" },
  ];

  test("of an edited answer are kept only where they differ from the sent one", async () => {
    const { kept, view } = mountCard(answeredPart(stored));
    fireEvent.click(button(messages.chat.askUser.edit));
    typeInSecondQuestion();
    await close(view);
    expect(kept).toEqual([KEPT]);
  });

  test("of a refused re-run stay in the card, over the restored answer", async () => {
    const refused = Promise.withResolvers<ChatAnswerDelivery>();
    const { kept, rerun, show } = mountCard(
      answeredPart(stored),
      async () => await refused.promise,
    );
    fireEvent.click(button(messages.chat.askUser.edit));
    typeInSecondQuestion();
    const rerunFromHere = async () => {
      await act(async () => {
        fireEvent.click(button(messages.chat.askUser.rerun));
      });
    };
    await rerunFromHere();
    // The page rewinds to the question, then shows the stored answer again
    // before the card is told.
    await show(pendingPart(input.questions));
    await show(answeredPart(stored));
    await act(async () => {
      refused.resolve("not_sent");
      await refused.promise;
    });
    expect(kept).toEqual([]);
    expect(screen.getByDisplayValue("Both, jointly")).not.toBeNull();
    await rerunFromHere();
    expect(rerun).toHaveLength(2);
    expect(rerun.at(1)).toEqual(rerun.at(0));
  });

  test("of a cancelled edit are given up", async () => {
    const { kept, view } = mountCard(answeredPart(stored));
    fireEvent.click(button(messages.chat.askUser.edit));
    typeInSecondQuestion();
    await act(async () => {
      fireEvent.click(button(messages.common.cancel));
    });
    await close(view);
    expect(kept).toEqual([]);
  });

  const typeInSecondQuestion = () => {
    fireEvent.click(button(messages.chat.askUser.custom));
    const field = screen.getAllByRole("textbox").at(1) ?? panic("no field");
    fireEvent.change(field, { target: { value: "Both, jointly" } });
  };
});
