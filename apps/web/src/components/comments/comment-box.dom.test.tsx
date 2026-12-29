import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic, Result } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";
import * as fc from "fast-check";

import type { CommentContent } from "@stll/api-contract/comments";
import { assertProperty } from "@stll/property-testing";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { CommentAnswer } from "@/components/comments/comment-draft.logic";
import messages from "@/i18n/langs/en.json";
import { toSafeId } from "@/lib/safe-id";

GlobalRegistrator.register({ url: "http://localhost:3000/", width: 1280 });

const { act, cleanup, fireEvent, render, screen } =
  await import("@testing-library/react");
const { Editor } = await import("@tiptap/core");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { tabCommentDraft, tabCommentEditDraft } =
  await import("@/components/inspector/tab-comment-drafts");
const { dropDraftsOfMissingTabs, tabDraft, useTabDrafts } =
  await import("@/components/inspector/tab-drafts");
const { CommentBox } = await import("./comment-box");
const { CommentRow } = await import("./comment-row");

const TAB = "task-1";
const COMMENT = toSafeId<"comment">("00000000-0000-4000-8000-00000000b001");
const STORED = "stored words";
const LABEL = messages.legalReader.annotations.editComment;
const NOBODY = {
  type: "items",
  items: { people: [] },
  retry: async () => await Promise.resolve(panic("There is nothing to retry")),
} as const;

type Kind = "new" | "edit";
type Submit = (content: CommentContent) => Promise<Result<void, unknown>>;

const NewComment = ({ onSubmit }: { onSubmit: Submit }) => {
  const value = useTabDrafts((drafts) => drafts[TAB]?.comment);
  return (
    <CommentBox
      draft={{ value, ...tabCommentDraft(TAB) }}
      label={LABEL}
      onSubmit={onSubmit}
      people={NOBODY}
      submitLabel="Send"
    />
  );
};

const WrittenComment = ({ onSubmit }: { onSubmit: Submit }) => {
  const value = useTabDrafts((drafts) => drafts[TAB]?.commentEdits?.[COMMENT]);
  return (
    <CommentRow
      comment={{
        id: COMMENT,
        authorId: "member",
        authorImage: null,
        authorName: "Member",
        body: STORED,
        createdAt: "2026-01-01T10:00:00.000Z",
        editedAt: null,
        mentions: [],
        mine: true,
      }}
      draft={{ value, ...tabCommentEditDraft(TAB, COMMENT) }}
      onDelete={async () => await Promise.resolve()}
      onSave={async ({ content }) => await onSubmit(content)}
      people={NOBODY}
    />
  );
};

const reset = () => {
  cleanup();
  dropDraftsOfMissingTabs(new Set());
};
afterEach(reset);
afterAll(async () => await unregisterDomEnvironment());

const box = () => screen.queryByRole("textbox", { name: LABEL });
const write = (text: string) => {
  const field = box();
  const editor = field !== null && "editor" in field ? field.editor : undefined;
  if (!(editor instanceof Editor)) {
    throw new TypeError("The comment box has no editor");
  }
  act(() => {
    editor.commands.setContent(text, { emitUpdate: true });
  });
};
const heldText = (kind: Kind) => {
  const draft = tabDraft(TAB);
  return (kind === "new" ? draft?.comment : draft?.commentEdits?.[COMMENT])
    ?.content.body;
};
const answerWith = (answer: CommentAnswer): Result<void, unknown> =>
  answer === "saved" ? Result.ok() : Result.err("refused");

const answers = fc.constantFrom<CommentAnswer>("saved", "refused");
const step = fc.oneof(
  fc.record({
    type: fc.constant("write"),
    text: fc.constantFrom("", "first words", "other words"),
  }),
  // The answer is there before the page has shown that anything was sent.
  fc.record({ type: fc.constant("sendAnswered"), answer: answers }),
  fc.record({ type: fc.constant("answer"), answer: answers }),
  fc.record({ type: fc.constant("send") }),
  fc.record({ type: fc.constant("reopen") }),
);
const writing = (text: string) => ({ type: "write", text }) as const;

test("a comment box follows the answer to what was sent and keeps newer words", async () => {
  await assertProperty(
    "a comment box follows the answer to what was sent and keeps newer words",
    fc.asyncProperty(
      fc.constantFrom<Kind>("new", "edit"),
      fc.array(step, { minLength: 1, maxLength: 8 }),
      async (kind, steps) => {
        reset();
        const submitted: string[] = [];
        let answered: Promise<Result<void, unknown>> | undefined;
        const submit: Submit = async ({ body }) => {
          submitted.push(body);
          return await (answered ?? Promise.reject(new TypeError("No answer")));
        };
        const Shown = kind === "new" ? NewComment : WrittenComment;
        const open = async () => {
          await act(async () => {
            render(
              <IntlProvider locale="en" messages={messages} timeZone="UTC">
                <FormattingProvider locale="en" timeZone="UTC">
                  <Shown onSubmit={submit} />
                </FormattingProvider>
              </IntlProvider>,
            );
          });
        };
        const edit = async () => {
          if (kind === "edit" && box() === null) {
            await act(async () => {
              fireEvent.click(screen.getByRole("button", { name: LABEL }));
            });
          }
        };
        await open();
        await edit();

        // What the box holds, or null while the comment is only shown.
        let shown: string | null = kind === "new" ? "" : STORED;
        let sent = 0;
        let waiting:
          { text: string; settle: (answer: CommentAnswer) => void } | undefined;
        // The box that sends lets nothing in until its answer.
        let isLocked = false;
        const settled = (answer: CommentAnswer, text: string) => {
          waiting = undefined;
          isLocked = false;
          if (answer === "saved" && (shown === text || shown === "")) {
            shown = kind === "new" ? "" : null;
          }
        };
        for (const next of steps) {
          switch (next.type) {
            case "write":
              if (isLocked) {
                break;
              }
              if (shown === null) {
                await edit();
              }
              write(next.text);
              shown = next.text;
              break;
            case "send":
            case "sendAnswered": {
              if (shown === null || isLocked) {
                break;
              }
              const field = box();
              const text = shown;
              const isSent = text !== "" && waiting === undefined;
              if (isSent) {
                sent += 1;
                if (next.type === "send") {
                  const answer = Promise.withResolvers<Result<void, unknown>>();
                  answered = answer.promise;
                  waiting = {
                    text,
                    settle: (how) => answer.resolve(answerWith(how)),
                  };
                  isLocked = true;
                } else {
                  answered = Promise.resolve(answerWith(next.answer));
                }
              }
              await act(async () => {
                fireEvent.keyDown(field ?? document.body, { key: "Enter" });
              });
              if (isSent && next.type === "sendAnswered") {
                settled(next.answer, text);
              }
              break;
            }
            case "answer":
              if (waiting !== undefined) {
                const { settle, text } = waiting;
                await act(async () => settle(next.answer));
                settled(next.answer, text);
              }
              break;
            case "reopen": {
              const held = heldText(kind);
              // Nothing unsaved is lost by closing the panel.
              if (shown !== null && shown !== "" && shown !== STORED) {
                expect(held).toBe(shown);
              }
              cleanup();
              await open();
              isLocked = false;
              shown = held ?? (kind === "new" ? "" : null);
              break;
            }
            default:
              next satisfies never;
          }
          expect(submitted.length).toBe(sent);
          expect(box()?.textContent ?? null).toBe(shown);
        }
      },
    ),
    {
      numRuns: 20,
      examples: [
        [
          "new",
          [writing("first words"), { type: "sendAnswered", answer: "saved" }],
        ],
        [
          "new",
          [
            writing("first words"),
            { type: "send" },
            { type: "reopen" },
            writing(""),
            { type: "answer", answer: "refused" },
          ],
        ],
        [
          "edit",
          [writing("first words"), { type: "sendAnswered", answer: "saved" }],
        ],
        [
          "edit",
          [
            writing("first words"),
            { type: "send" },
            { type: "reopen" },
            writing(""),
            { type: "answer", answer: "refused" },
          ],
        ],
      ],
    },
  );
});
