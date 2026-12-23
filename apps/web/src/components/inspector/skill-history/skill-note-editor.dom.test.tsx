import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Result } from "better-result";
import { afterAll, afterEach, expect, mock, test } from "bun:test";

import type { MarkdownHybridEditorProps } from "@stll/markdown-editor";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/cs.json";
import { knowledgeKeys } from "@/lib/knowledge/queries";
import { toSafeId } from "@/lib/safe-id";

import type { SkillCommentRow } from "./skill-history.logic";

GlobalRegistrator.register({ url: "http://localhost:3000" });
const { act, cleanup, fireEvent, render, screen } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { SkillNoteEditor } = await import("./skill-note-editor");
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
  const button = noteButton();
  expect(button?.getAttribute("aria-disabled")).not.toBe("true");
  fireEvent.click(button ?? document.body);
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
