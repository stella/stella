import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import type {
  AskUserOutput,
  AskUserQuestion,
} from "@stll/api-contract/chat-ask-user";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({
  url: "http://localhost:3000/knowledge/tools/skills/new",
});
const { act } = await import("react");
const { cleanup, fireEvent, render, within } =
  await import("@testing-library/react");
// Each registration gets a new document, even in a repeated test run.
const screen = within(document.body);
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { default: messages } = await import("@/i18n/langs/en.json");
const { askUserCardDrafts } =
  await import("@/features/chat/chat-question-drafts");
const { SkillQuestions } =
  await import("@/routes/knowledge/-member/skill-build/skill-questions");
afterEach(async () => {
  await act(async () => cleanup());
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const side = {
  question: "Who do you represent?",
  reason: "Sets the perspective.",
  options: ["Tenant\nCheck the notice dates.", "Landlord"],
  default: "Landlord",
};
const mount = (
  questions: AskUserQuestion[],
  outcome: "sent" | "not_sent" = "sent",
) => {
  const answers: AskUserOutput[] = [];
  const kept: string[] = [];
  const view = render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <SkillQuestions
          toolCallId="question"
          step={0}
          questions={questions}
          back={() => {}}
          keep={(words) => {
            kept.push(words);
          }}
          submit={async (output) => {
            answers.push(output);
            return outcome;
          }}
        />
      </FormattingProvider>
    </IntlProvider>,
  );
  return { answers, kept, view };
};
const pressContinue = () =>
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
test("a suggestion is not selected and the original answer reaches the chat", async () => {
  const { answers } = mount([side]);
  expect(screen.getAllByRole("radio")).toHaveLength(3);
  expect(screen.queryAllByRole("radio", { checked: true })).toHaveLength(0);
  pressContinue();
  expect(screen.getByRole("alert").textContent).toBe(
    "Choose an answer or write your own.",
  );
  expect(answers).toHaveLength(0);
  fireEvent.click(screen.getByText("Tenant"));
  expect(screen.queryByRole("alert")).toBeNull();
  await act(async () => {
    pressContinue();
  });
  expect(answers).toEqual([
    {
      answers: [
        { question: side.question, answer: "Tenant\nCheck the notice dates." },
      ],
    },
  ]);
});
test("Back keeps personal wording and Continue sends one complete set in order", async () => {
  const { answers } = mount([
    side,
    {
      question: "Read which files?",
      reason: "Sets scope.",
      selection: "multiple",
      options: ["Lease", "Letters"],
    },
  ]);
  fireEvent.click(screen.getByText("My own answer"));
  pressContinue();
  expect(screen.getByRole("alert").textContent).toBe(
    "Write your answer first.",
  );
  fireEvent.change(screen.getByRole("textbox"), {
    target: { value: "A guarantor" },
  });
  pressContinue();
  fireEvent.click(screen.getByText("Letters"));
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  expect(screen.getByDisplayValue("A guarantor")).toBeDefined();
  pressContinue();
  expect(answers).toHaveLength(0);
  await act(async () => {
    pressContinue();
  });
  expect(answers).toEqual([
    {
      answers: [
        { question: side.question, answer: "A guarantor" },
        { question: "Read which files?", selected: ["Letters"] },
      ],
    },
  ]);
});
test("leaving with an unfinished answer keeps the words for the composer", async () => {
  const { view, kept } = mount([
    { question: "Which court?", reason: "Sets jurisdiction." },
  ]);
  fireEvent.change(screen.getByRole("textbox"), {
    target: { value: "County court" },
  });
  await act(async () => view.unmount());
  expect(kept).toHaveLength(1);
  expect(kept[0]).toContain("County court");
});

test("an answer that did not go out stays editable", async () => {
  const { answers } = mount([side], "not_sent");
  fireEvent.click(screen.getByText("Landlord"));
  await act(async () => {
    pressContinue();
  });
  expect(screen.getByRole("button", { name: "Continue" })).toBeDefined();
  expect(
    screen.getByRole("radio", { name: "Landlord", checked: true }),
  ).toBeDefined();
  fireEvent.click(screen.getByText("Tenant"));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(answers).toHaveLength(1);
});

test("returning from own words starts with only the option just ticked", async () => {
  const { answers } = mount([
    {
      question: "Files?",
      reason: "Sets scope.",
      selection: "multiple",
      options: ["First", "Second"],
    },
  ]);
  for (const label of ["First", "Second", "My own answer", "First"]) {
    fireEvent.click(screen.getByText(label));
  }
  await act(async () => {
    pressContinue();
  });
  expect(answers).toEqual([
    { answers: [{ question: "Files?", selected: ["First"] }] },
  ]);
});

test("the chat can read just the current picks while the question is open", async () => {
  const { view } = mount([side]);
  fireEvent.click(screen.getByText("Landlord"));
  expect(askUserCardDrafts.read("question")?.[0]?.picked).toEqual(["Landlord"]);
  await act(async () => view.unmount());
  expect(askUserCardDrafts.read("question")).toBeUndefined();
});
