import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { Result } from "better-result";
import { afterAll, afterEach, expect, mock, test } from "bun:test";

import type { MarkdownHybridEditorProps } from "@stll/markdown-editor";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/cs.json";
import { toSafeId } from "@/lib/safe-id";

import type { SkillCommentRow } from "./skill-history.logic";

GlobalRegistrator.register({ url: "http://localhost:3000" });
const { act, cleanup, render, fireEvent, screen } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");

// EditContext paints its own selection. Stand in only for that engine and its
// measured viewport, keeping the real toolbar, note and save adapter mounted.
const SelectionEditor = (props: MarkdownHybridEditorProps) => {
  expect(props).not.toHaveProperty("onAddComment");
  return (
    <button
      type="button"
      data-ranges={JSON.stringify(props.highlights)}
      onClick={(event) =>
        props.onRangeSelection?.({
          start: 2,
          end: 7,
          doc: document,
          host: event.currentTarget,
          anchorRect: new DOMRect(100, 100, 1, 18),
          clear: () => props.onRangeSelection?.(null),
        })
      }
    >
      {props.markdown}
    </button>
  );
};
const { SkillCommentEditor } = await import("./skill-comment-editor");
const { CommentList } = await import("./comment-list");
afterEach(cleanup);
afterAll(unregisterDomEnvironment);

const revisionId = toSafeId<"agentSkillRevision">(
  "00000000-0000-4000-8000-000000000001",
);
const markdown = "A quote here";
const setup = (role: string) => {
  const save = mock(
    async (_input: {
      start: number;
      end: number;
      body: string;
      revisionId: string;
    }) => Result.ok(undefined),
  );
  const view = (comments: SkillCommentRow[]) => (
    <IntlProvider locale="cs" messages={messages}>
      <FormattingProvider locale="cs" timeZone="UTC">
        <CommentList
          role={role}
          authorName={() => "Ada"}
          canManage={false}
          comments={comments}
          currentRevisionId={revisionId}
          onDelete={async () => undefined}
          onToggleResolved={() => {}}
          userId="author"
        />
        <SkillCommentEditor
          Editor={SelectionEditor}
          editor={{
            markdown,
            label: "Body",
            allowsImageSource: () => false,
            onOpenLink: () => {},
            onMarkdownChange: () => {},
          }}
          comments={comments}
          frontmatterLength={12}
          onSave={save}
          revisionId={revisionId}
          role={role}
        />
      </FormattingProvider>
    </IntlProvider>
  );
  const { rerender } = render(view([]));
  const select = (height = 500) => {
    const host = screen.getByText(markdown);
    for (
      let node = host.parentElement;
      node !== null;
      node = node.parentElement
    ) {
      node.style.overflowX = "visible";
      node.style.overflowY = "visible";
    }
    host.style.overflowX = "auto";
    host.style.overflowY = "auto";
    host.getBoundingClientRect = () => new DOMRect(0, 0, 500, height);
    fireEvent.click(host);
  };
  const compose = () => {
    select();
    expect(screen.queryByRole("textbox")).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: messages.folio.comment }),
    );
    expect(screen.getAllByRole("textbox")).toHaveLength(1);
    return screen.getByPlaceholderText("Napište komentář…");
  };
  return {
    save,
    select,
    compose,
    refresh: (row: SkillCommentRow) => rerender(view([row])),
  };
};

const row: SkillCommentRow = {
  id: toSafeId<"agentSkillComment">("00000000-0000-4000-8000-000000000002"),
  authorId: "author",
  body: "Note",
  anchorText: "quote",
  rangeStart: 14,
  rangeEnd: 19,
  revisionId,
  proposalId: null,
  createdAt: "2026-01-01T00:00:00Z",
  resolvedAt: null,
  resolvedBy: null,
};

test("a member comments on a read-only skill and sees one note over the saved source range", async () => {
  const { save, compose, refresh } = setup("member");
  const field = compose();
  fireEvent.change(field, { target: { value: "  Note  " } });
  fireEvent.keyDown(field, { key: "Enter", shiftKey: true });
  fireEvent.keyDown(field, { key: "Enter", isComposing: true });
  expect(save).not.toHaveBeenCalled();
  await act(async () => {
    fireEvent.keyDown(field, { key: "Enter", ctrlKey: true });
  });
  expect(save).toHaveBeenCalledTimes(1);
  expect(save).toHaveBeenCalledWith({
    revisionId,
    start: 14,
    end: 19,
    body: "Note",
  });
  expect(screen.queryByRole("textbox")).toBeNull();
  await act(async () => {
    refresh(row);
  });
  expect(screen.getAllByText("Note")).toHaveLength(1);
  expect(screen.getByText(markdown).dataset["ranges"]).toBe(
    JSON.stringify([{ start: 2, end: 7 }]),
  );
});

test("empty Enter and Escape do not publish", () => {
  const { save, compose } = setup("member");
  const field = compose();
  fireEvent.keyDown(field, { key: "Enter" });
  fireEvent.keyDown(field, { key: "Escape" });
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(save).not.toHaveBeenCalled();
});

test.each(["intern", "external"])(
  "no selection action without the comment grant (%s)",
  async (role) => {
    const { select, refresh } = setup(role);
    select();
    expect(screen.queryByRole("toolbar")).toBeNull();
    await act(async () => {
      refresh(row);
    });
    expect(screen.getAllByText("Note")).toHaveLength(1);
    expect(
      screen.queryByRole("button", {
        name: messages.skillHistory.resolveComment,
      }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: messages.common.delete }),
    ).toBeNull();
  },
);

test("an outside press dismisses the selection toolbar", () => {
  const { select } = setup("member");
  select();
  expect(screen.getByRole("toolbar")).toBeTruthy();
  fireEvent.pointerDown(document.body);
  expect(screen.queryByRole("toolbar")).toBeNull();
});

test("a mismatched quote stays readable without attaching to unrelated words", async () => {
  const { refresh } = setup("member");
  await act(async () => {
    refresh({ ...row, anchorText: "other" });
  });
  expect(screen.getByText("Note")).toBeTruthy();
  expect(screen.getByText(markdown).dataset["ranges"]).toBe("[]");
});

test("a caret outside the skill scroll pane offers no toolbar", () => {
  const { select } = setup("member");
  select(80);
  expect(screen.queryByRole("toolbar")).toBeNull();
});
