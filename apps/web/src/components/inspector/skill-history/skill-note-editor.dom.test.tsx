import { useState } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Result } from "better-result";
import { afterAll, afterEach, expect, mock, test } from "bun:test";

import type { MarkdownHybridEditorProps } from "@stll/markdown-editor";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import messages from "@/i18n/langs/cs.json";
import { toSafeId } from "@/lib/safe-id";

import { proposalGroups } from "./skill-history.logic";
import type { SkillCommentRow } from "./skill-history.logic";
import type { SkillBodyReview } from "./use-skill-body-review";

GlobalRegistrator.register({ url: "http://localhost:3000" });
const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { useExternalSyncEffect } = await import("@stll/ui/effects");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { knowledgeKeys } = await import("@/lib/knowledge/queries");
const { SkillNoteEditor } = await import("./skill-note-editor");
const { placeNotes } = await import("./skill-notes.logic");
const { SkillReviewMenu } = await import("./skill-review-panel");
afterEach(cleanup);
afterAll(unregisterDomEnvironment);

const revisionId = toSafeId<"agentSkillRevision">(
  "00000000-0000-4000-8000-000000000001",
);
const USER = {
  activeOrganizationId: "org",
  email: "ada@example.com",
  id: "user",
  image: null,
  name: "Ada",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};
const FRONTMATTER = "---\nname: x\n---\n";
const SHOWN = "A quote here";

// EditContext paints its own selection. Stand in only for that engine, keeping
// the real toolbar, note and save adapter mounted.
const engineSelecting = (text: string) => {
  const SelectionEditor = ({
    findHighlights,
    markdown,
    onRangeSelection,
  }: MarkdownHybridEditorProps) => (
    <button
      data-ranges={JSON.stringify(
        findHighlights?.(markdown).map(({ start, end }) =>
          markdown.slice(start, end),
        ),
      )}
      onClick={(event) =>
        onRangeSelection?.({
          anchorRect: new DOMRect(100, 100, 1, 18),
          clear: () => onRangeSelection(null),
          doc: document,
          end: markdown.indexOf(text) + text.length,
          host: event.currentTarget,
          start: markdown.indexOf(text),
          text,
        })
      }
      type="button"
    >
      {markdown}
    </button>
  );
  return SelectionEditor;
};

type SetupOptions = {
  comments?: readonly SkillCommentRow[];
  published: string;
  selected: string;
  writable?: boolean;
};

const setup = ({
  comments = [],
  published,
  selected,
  writable = true,
}: SetupOptions) => {
  const save = mock(
    async (_note: {
      body: string;
      end: number;
      revisionId: string;
      start: number;
    }) => Result.ok(undefined),
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(
    knowledgeKeys.skills.revision("org", "user", "skill", revisionId),
    { body: `${FRONTMATTER}${published}` },
  );
  render(
    <QueryClientProvider client={client}>
      <AuthenticatedUserProvider user={USER}>
        <IntlProvider locale="cs" messages={messages}>
          <SkillNoteEditor
            Editor={engineSelecting(selected)}
            comments={comments}
            editor={{
              allowsImageSource: () => false,
              label: "Body",
              markdown: SHOWN,
              onMarkdownChange: () => {},
              onOpenLink: () => {},
            }}
            onSave={save}
            publishedRevisionId={revisionId}
            skillId="skill"
            writable={writable}
          />
        </IntlProvider>
      </AuthenticatedUserProvider>
    </QueryClientProvider>,
  );
  const host = screen.getByText(SHOWN);
  for (let node = host.parentElement; node; node = node.parentElement) {
    node.style.overflowX = "visible";
    node.style.overflowY = "visible";
  }
  host.style.overflowX = "auto";
  host.style.overflowY = "auto";
  host.getBoundingClientRect = () => new DOMRect(0, 0, 500, 500);
  fireEvent.click(host);
  return { host, save };
};

const noteButton = () =>
  screen.queryByRole("button", { name: messages.common.note });

test("a passage found once in the published text takes a note there", async () => {
  // The draft on screen moved the passage: the published place is what counts.
  const published = "Before all, a quote stands";
  const { host, save } = setup({ published, selected: "quote" });
  const button = screen.getByRole("button", { name: messages.common.note });
  expect(isDisabledControl(button)).toBe(false);
  fireEvent.click(button);
  const field = screen.getByPlaceholderText(
    messages.skillHistory.notePlaceholder,
  );
  expect(host.dataset["ranges"]).toBe(JSON.stringify(["quote"]));

  // What is typed outlives a click elsewhere on the page.
  fireEvent.change(field, { target: { value: "  Too vague  " } });
  fireEvent.pointerDown(document.body);
  expect(screen.getByRole("textbox")).toBeTruthy();
  fireEvent.keyDown(field, { key: "Enter", shiftKey: true });
  expect(save).not.toHaveBeenCalled();
  await act(async () => {
    fireEvent.keyDown(field, { key: "Enter" });
  });
  const start = FRONTMATTER.length + published.indexOf("quote");
  expect(save).toHaveBeenCalledWith({
    body: "Too vague",
    end: start + "quote".length,
    revisionId,
    start,
  });
  expect(screen.queryByRole("textbox")).toBeNull();
});

test.each([
  [
    "is not published",
    "Something else",
    messages.skillHistory.noteNotPublished,
  ],
  ["is there twice", "quote and quote", messages.skillHistory.noteTextRepeats],
])(
  "a passage that %s says why it takes no note",
  (_case, published, reason) => {
    const { save } = setup({ published, selected: "quote" });
    // The disabled button also describes itself with the reason, hidden.
    expect(screen.getByText(reason, { ignore: "[hidden]" })).toBeTruthy();
    fireEvent.click(noteButton() ?? document.body);
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(save).not.toHaveBeenCalled();
  },
);

test("a click elsewhere puts the offer away, and Escape does too", () => {
  const { host } = setup({ published: SHOWN, selected: "quote" });
  expect(noteButton()).toBeTruthy();
  fireEvent.pointerDown(document.body);
  expect(noteButton()).toBeNull();
  fireEvent.click(host);
  fireEvent.keyDown(host, { key: "Escape" });
  expect(noteButton()).toBeNull();
});

test("without the comment permission a selection offers nothing", () => {
  setup({ published: SHOWN, selected: "quote", writable: false });
  expect(noteButton()).toBeNull();
});

const NOTES: readonly SkillCommentRow[] = ["quote", "here"].map(
  (anchorText, index) => ({
    anchorText,
    authorId: "user",
    body: `Note on ${anchorText}`,
    createdAt: "2026-01-01T10:00:00Z",
    id: toSafeId<"agentSkillComment">(
      `00000000-0000-4000-8000-00000000001${String(index)}`,
    ),
    proposalId: null,
    rangeEnd: 1,
    rangeStart: 0,
    resolvedAt: null,
    resolvedBy: null,
    revisionId,
  }),
);

/** Reports the active passage the way the engine does, `top` px down. */
const enginePlacing = (top: number) => {
  const PlacingEditor = ({
    findHighlights,
    markdown,
    onActiveHighlight,
    onMarkdownChange,
  }: MarkdownHybridEditorProps) => {
    const active = findHighlights?.(markdown).find(
      ({ state }) => state === "active",
    )?.start;
    useExternalSyncEffect(() => {
      const host = screen.getByTestId("text");
      onActiveHighlight?.(
        active === undefined
          ? null
          : { doc: document, host, rect: new DOMRect(100, top, 40, 18) },
      );
    }, [active, onActiveHighlight]);
    return (
      <textarea
        data-testid="text"
        dir="ltr"
        onChange={({ currentTarget }) => onMarkdownChange(currentTarget.value)}
        value={markdown}
      />
    );
  };
  return PlacingEditor;
};

/** The panel in the header and the text below it, as the page holds them. */
const showPage = ({ top = 100 }: { top?: number } = {}) => {
  const calls: string[] = [];
  const Editor = enginePlacing(top);
  const Page = () => {
    const [shown, setShown] = useState(SHOWN);
    const [rows, setRows] = useState(NOTES);
    const [openId, setOpenId] = useState<string | null>(null);
    const notes = placeNotes(rows, shown);
    const noteActions: SkillBodyReview["noteActions"] = {
      authorName: () => "Ada",
      canDelete: () => true,
      canResolve: true,
      onDelete: async ({ id }) => {
        setRows((current) => current.filter((row) => row.id !== id));
        return "done";
      },
      onToggleResolved: ({ body }) => {
        calls.push(body);
      },
    };
    const comments: SkillBodyReview["views"]["comments"] = {
      type: "items",
      items: { items: [...rows] },
      retry: async () => await Promise.reject(new TypeError("not asked")),
    };
    const review = {
      actions: { drafting: null },
      authorName: () => "Ada",
      canManage: true,
      canPropose: false,
      noteActions,
      notes,
      groups: proposalGroups([], "viewer", true),
      openCount: 0,
      openNote: ({ id }: { id: string }) => setOpenId(id),
      openProposal: () => undefined,
      openProposalId: null,
      proposals: [],
      proposeFromNotes: async () => {},
      suggestImprovements: async () => {},
      views: { comments, proposals: { type: "empty" as const } },
    };
    const note = notes.find(
      ({ id, place }) => id === openId && place === "text",
    );
    return (
      <>
        <SkillReviewMenu compact={false} review={review} />
        <button type="button">{messages.common.close}</button>
        <SkillNoteEditor
          Editor={Editor}
          comments={rows}
          editor={{
            allowsImageSource: () => false,
            label: "Body",
            markdown: shown,
            onMarkdownChange: setShown,
            onOpenLink: () => {},
          }}
          onSave={async () => Result.ok(undefined)}
          opened={
            note === undefined
              ? null
              : { actions: noteActions, note, onClose: () => setOpenId(null) }
          }
          publishedRevisionId={revisionId}
          skillId="skill"
          writable
        />
      </>
    );
  };
  render(
    <QueryClientProvider client={new QueryClient()}>
      <AuthenticatedUserProvider user={USER}>
        <IntlProvider locale="cs" messages={messages} timeZone="UTC">
          <FormattingProvider locale="cs" timeZone="UTC">
            <Page />
          </FormattingProvider>
        </IntlProvider>
      </AuthenticatedUserProvider>
    </QueryClientProvider>,
  );
  const text = screen.getByTestId("text");
  for (let node = text.parentElement; node; node = node.parentElement) {
    node.style.overflowX = "visible";
    node.style.overflowY = "visible";
  }
  return { calls };
};

const reviewButton = () =>
  screen.getByRole("button", {
    name: new RegExp(messages.skillHistory.proposals, "u"),
  });
const card = () => screen.queryByRole("group", { name: messages.common.note });

const openFromPanel = async (passage: string) => {
  const trigger = reviewButton();
  trigger.focus();
  fireEvent.click(trigger);
  fireEvent.click(await screen.findByRole("button", { name: passage }));
};

const cardOn = async (passage: string) => {
  await openFromPanel(passage);
  const opened = await screen.findByRole("group", {
    name: messages.common.note,
  });
  await waitFor(() => expect(document.activeElement === opened).toBe(true));
  return within(opened);
};

const focusIsBack = async () =>
  await waitFor(() => {
    expect(card() === null).toBe(true);
    expect(document.activeElement === reviewButton()).toBe(true);
  });

test("a note opened from the panel stands beside its passage, one at a time", async () => {
  const { calls } = showPage();
  const first = await cardOn("quote");
  expect(first.getByText("Note on quote")).toBeTruthy();
  expect(first.getByText("Ada")).toBeTruthy();
  fireEvent.click(
    first.getByRole("button", { name: messages.skillHistory.resolveNote }),
  );
  expect(calls).toEqual(["Note on quote"]);
  expect(card() === null).toBe(false);

  const second = await cardOn("here");
  expect(second.getByText("Note on here")).toBeTruthy();
  expect(screen.queryByText("Note on quote") === null).toBe(true);
});

test("Escape closes the note and the focus returns to the panel's button", async () => {
  showPage();
  await cardOn("quote");
  // The page's own Escape, such as the chat's, waits for the next press.
  const page = mock((_event: KeyboardEvent) => undefined);
  window.addEventListener("keydown", page);
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  await focusIsBack();
  expect(page).not.toHaveBeenCalled();
  fireEvent.keyDown(document.body, { key: "Escape" });
  expect(page).toHaveBeenCalledTimes(1);
  window.removeEventListener("keydown", page);
});

test("a click outside closes the note and leaves the focus where it went", async () => {
  showPage();
  const opened = await cardOn("quote");
  fireEvent.click(opened.getByText("Note on quote"));
  expect(card() === null).toBe(false);
  const elsewhere = screen.getByRole("button", {
    name: messages.common.close,
  });
  elsewhere.focus();
  fireEvent.click(elsewhere);
  await waitFor(() => expect(card() === null).toBe(true));
  const { promise, resolve } = Promise.withResolvers<number>();
  requestAnimationFrame(resolve);
  await promise;
  expect(document.activeElement === elsewhere).toBe(true);
});

test("the question before deleting keeps the note, and deleting returns the focus", async () => {
  showPage();
  const opened = await cardOn("quote");
  const ask = async () => {
    fireEvent.click(
      opened.getByRole("button", { name: messages.common.delete }),
    );
    return within(await screen.findByRole("alertdialog"));
  };
  const cancelled = await ask();
  fireEvent.click(
    cancelled.getByRole("button", { name: messages.common.cancel }),
  );
  await waitFor(() =>
    expect(screen.queryByRole("alertdialog") === null).toBe(true),
  );
  expect(card() === null).toBe(false);
  const confirmed = await ask();
  await act(async () => {
    fireEvent.click(
      confirmed.getByRole("button", { name: messages.common.delete }),
    );
  });
  await focusIsBack();
});

test("editing the passage away closes the note, and undoing opens nothing", async () => {
  showPage();
  await cardOn("quote");
  const text = screen.getByTestId("text");
  fireEvent.change(text, { target: { value: `Now ${SHOWN}` } });
  expect(card() === null).toBe(false);
  fireEvent.change(text, { target: { value: "Nothing here" } });
  expect(card() === null).toBe(true);
  fireEvent.change(text, { target: { value: SHOWN } });
  expect(card() === null).toBe(true);
});

test("a note whose passage is out of view waits for it", async () => {
  showPage({ top: 100_000 });
  await openFromPanel("quote");
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "quote" }) === null).toBe(true),
  );
  expect(card() === null).toBe(true);
});
