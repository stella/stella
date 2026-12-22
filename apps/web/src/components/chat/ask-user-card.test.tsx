import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, test } from "bun:test";
import { IntlProvider } from "use-intl";

import { createTestState } from "@stll/test-state";

import type {
  AskUserInput,
  ChatAnonRestoration,
  RegisteredChatUIToolCallPart,
} from "@/components/chat/chat-ui-tools";
import { FormattingProvider } from "@/i18n/formatting-context";
import messages from "@/i18n/langs/en.json";

type AskUserPart = Extract<RegisteredChatUIToolCallPart, { name: "ask-user" }>;

const state = createTestState({ file: import.meta.path, config: {} });
state.setEnvIfAbsent("VITE_API_URL", "https://api.example.test");

const { AskUserCard } = await import("@/components/chat/ask-user-card");

const renderWithIntl = (children: ReactNode) =>
  renderToStaticMarkup(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        {children}
      </FormattingProvider>
    </IntlProvider>,
  );

const createAskUserPart = (
  questions: AskUserInput["questions"],
  analysis = "Need a clarification before continuing.",
): AskUserPart => {
  const input: AskUserInput = {
    analysis,
    questions,
  };

  return {
    arguments: JSON.stringify(input),
    id: "tool-call-ask-user",
    input,
    state: "input-complete",
    name: "ask-user",
    type: "tool-call",
  } satisfies AskUserPart;
};

describe("ask-user clarification card", () => {
  const imageFormats = [
    {
      format: "Markdown",
      analysis: "![Referenced diagram](https://example.test/diagram.png)",
    },
    {
      format: "HTML",
      analysis:
        '<img src="https://example.test/diagram.png" alt="Referenced diagram">',
    },
  ];
  const restorationModes = [
    { mode: "plain", restorationPairs: [] },
    {
      mode: "restored",
      restorationPairs: [{ original: "Sample name", placeholder: "Person_1" }],
    },
  ] satisfies { mode: string; restorationPairs: ChatAnonRestoration[] }[];

  for (const { format, analysis } of imageFormats) {
    for (const { mode, restorationPairs } of restorationModes) {
      test(`renders ${format} image labels in ${mode} analysis`, () => {
        const html = renderWithIntl(
          <AskUserCard
            answer={undefined}
            isAwaitingUser
            onSubmit={async () => await Promise.resolve("sent")}
            onUnsentWords={() => undefined}
            part={createAskUserPart(
              [
                {
                  question: "Which option should I use?",
                  reason: "The answer determines the next step.",
                },
              ],
              `Sample name\n\n${analysis}`,
            )}
            restorationPairs={restorationPairs}
          />,
        );

        expect(html).toContain("Referenced diagram");
        expect(html).toContain("Sample name");
        expect(html).not.toContain("<img");
        expect(html).not.toContain('as="image"');
        expect(html).not.toMatch(
          /<(?:iframe|object|embed|source|video|audio)\b/iu,
        );
        expect(html).not.toContain("https://example.test/diagram.png");
      });
    }
  }

  // A user who types instead of answering supersedes the turn. The server
  // stores the call as an error without its questions when it accepts that
  // message; until that lands, the live card shows the same heading-only
  // block and no form, so nothing invites an answer nobody accepts.
  test("shows only its heading once a later message withdrew it", () => {
    const html = renderWithIntl(
      <AskUserCard
        answer={undefined}
        isAwaitingUser={false}
        onSubmit={async () => await Promise.resolve("sent")}
        onUnsentWords={() => undefined}
        part={createAskUserPart([
          {
            question: "Which jurisdiction should I use?",
            reason: "The answer changes the legal analysis.",
          },
        ])}
      />,
    );

    expect(html).toContain("Asking for clarification");
    expect(html).not.toContain("<form");
    expect(html).not.toContain("Which jurisdiction should I use?");
  });

  test("renders free-text prompts as a submit form", () => {
    const html = renderWithIntl(
      <AskUserCard
        answer={undefined}
        isAwaitingUser
        onSubmit={async () => await Promise.resolve("sent")}
        onUnsentWords={() => undefined}
        part={createAskUserPart([
          {
            question: "Which jurisdiction should I use?",
            reason: "The answer changes the legal analysis.",
          },
        ])}
      />,
    );

    expect(html).toContain("<form");
    expect(html).toContain('type="text"');
    expect(html).toContain('type="submit"');
    // A label may sit in the button's cut-to-fit span.
    expect(html).toMatch(/>Submit answers<\/(?:span><\/)?button>/u);
  });

  test("keeps option chips out of form submission semantics", () => {
    const html = renderWithIntl(
      <AskUserCard
        answer={undefined}
        isAwaitingUser
        onSubmit={async () => await Promise.resolve("sent")}
        onUnsentWords={() => undefined}
        part={createAskUserPart([
          {
            options: ["Czech law", "Spanish law"],
            question: "Which jurisdiction should I use?",
            reason: "The answer changes the legal analysis.",
          },
        ])}
      />,
    );

    expect(html).toContain('type="submit"');
    expect(html).toMatch(
      /<button[^>]*type="button"[^>]*>(?:<span[^>]*>)?Czech law(?:<\/span>)?<\/button>/u,
    );
    expect(html).toMatch(
      /<button[^>]*type="button"[^>]*>(?:<span[^>]*>)?Spanish law(?:<\/span>)?<\/button>/u,
    );
  });
});
