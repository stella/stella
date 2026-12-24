import type { ComponentProps } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";
import { toSafeId } from "@/lib/safe-id";

import type { SkillNote } from "./skill-notes.logic";

GlobalRegistrator.register({ url: "http://localhost:3000" });
const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { Popover, PopoverContent, PopoverTrigger } =
  await import("@stll/ui/popover");
const { SkillNoteList } = await import("./skill-note-list");
afterEach(cleanup);
afterAll(unregisterDomEnvironment);

const note = (number: number, change: Partial<SkillNote> = {}): SkillNote => ({
  id: toSafeId<"agentSkillComment">(
    `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`,
  ),
  anchorText: `passage ${String(number)}`,
  authorId: "ada",
  body: `Note ${String(number)}`,
  createdAt: "2026-01-01T10:00:00Z",
  place: "text",
  proposalId: null,
  rangeEnd: 9,
  rangeStart: 0,
  resolvedAt: null,
  resolvedBy: null,
  revisionId: toSafeId<"agentSkillRevision">(
    "00000000-0000-4000-8000-000000000001",
  ),
  ...change,
});

const show = ({
  notes,
  onOpen = () => undefined,
  picker = null,
  ...actions
}: Pick<ComponentProps<typeof SkillNoteList>, "notes"> &
  Partial<Pick<ComponentProps<typeof SkillNoteList>, "onOpen" | "picker">> &
  Partial<ComponentProps<typeof SkillNoteList>["actions"]>) =>
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        {/* Where the page shows them: a question must not close the list. */}
        <Popover defaultOpen>
          <PopoverTrigger>{messages.skillHistory.proposals}</PopoverTrigger>
          <PopoverContent>
            <SkillNoteList
              actions={{
                authorName: () => "Ada",
                canDelete: () => true,
                canResolve: true,
                onDelete: async () => "done",
                onToggleResolved: () => undefined,
                ...actions,
              }}
              notes={notes}
              onOpen={onOpen}
              picker={picker}
            />
          </PopoverContent>
        </Popover>
      </FormattingProvider>
    </IntlProvider>,
  );

const rowOf = (body: string) => {
  const row = screen.getByText(body).closest("li");
  if (row === null) {
    throw new TypeError(`no row for ${body}`);
  }
  return within(row);
};

test("a note leads to its passage only where the text still has it", () => {
  const opened: string[] = [];
  show({
    notes: [
      note(1),
      note(2, { place: "changed" }),
      note(3, {
        place: "proposal",
        proposalId: toSafeId<"agentSkillProposal">(
          "00000000-0000-4000-8000-000000000002",
        ),
      }),
    ],
    onOpen: ({ body }) => {
      opened.push(body);
    },
  });

  fireEvent.click(rowOf("Note 1").getByRole("button", { name: "passage 1" }));
  const changed = rowOf("Note 2");
  expect(changed.getByText("passage 2")).toBeTruthy();
  expect(changed.getByText(messages.skillHistory.noteTextChanged)).toBeTruthy();
  expect(changed.queryByRole("button", { name: "passage 2" })).toBeNull();
  fireEvent.click(
    rowOf("Note 3").getByRole("button", { name: messages.common.openProposal }),
  );
  expect(opened).toEqual(["Note 1", "Note 3"]);
});

test("notes are settled and deleted only by those who may", () => {
  const { unmount } = show({
    canDelete: ({ body }) => body === "Note 1",
    notes: [note(1), note(2, { resolvedAt: "2026-01-02T00:00:00Z" })],
  });
  const names = (body: string) =>
    rowOf(body)
      .getAllByRole("button")
      .flatMap((button) => button.getAttribute("aria-label") ?? []);
  expect(names("Note 1")).toEqual([
    messages.skillHistory.resolveNote,
    messages.common.delete,
  ]);
  expect(names("Note 2")).toEqual([messages.inspector.review.reopen]);
  unmount();

  show({ canResolve: false, notes: [note(1)] });
  expect(names("Note 1")).toEqual([]);
});

test("the notes for a proposal are picked by the person, a full one takes no more", () => {
  const picks: [string, boolean][] = [];
  show({
    notes: [
      note(1),
      note(2),
      note(3),
      note(4, { resolvedAt: "2026-01-02T00:00:00Z" }),
    ],
    picker: {
      canPick: ({ body }) => body !== "Note 3",
      isPicked: ({ body }) => body === "Note 1",
      onPick: ({ body }, picked) => {
        picks.push([body, picked]);
      },
    },
  });
  fireEvent.click(rowOf("Note 1").getByRole("checkbox"));
  fireEvent.click(rowOf("Note 2").getByRole("checkbox"));
  fireEvent.click(rowOf("Note 3").getByRole("checkbox"));
  expect(picks).toEqual([
    ["Note 1", false],
    ["Note 2", true],
  ]);
  expect(rowOf("Note 4").queryByRole("checkbox")).toBeNull();
});

const askToDelete = async (body: string) => {
  fireEvent.click(
    rowOf(body).getByRole("button", { name: messages.common.delete }),
  );
  return within(await screen.findByRole("alertdialog"));
};

test("a note is deleted only after the person confirms it", async () => {
  const deleted: string[] = [];
  show({
    notes: [note(1), note(2)],
    onDelete: async ({ body }) => {
      deleted.push(body);
      return "done";
    },
  });

  const cancelled = await askToDelete("Note 1");
  expect(cancelled.getByText(messages.common.deleteNoteTitle)).toBeTruthy();
  fireEvent.click(
    cancelled.getByRole("button", { name: messages.common.cancel }),
  );
  await waitFor(() =>
    expect(screen.queryByRole("alertdialog") === null).toBe(true),
  );
  expect(deleted).toEqual([]);
  expect(screen.getByText("Note 1")).toBeTruthy();

  const confirmed = await askToDelete("Note 2");
  await act(async () => {
    fireEvent.click(
      confirmed.getByRole("button", { name: messages.common.delete }),
    );
  });
  await waitFor(() =>
    expect(screen.queryByRole("alertdialog") === null).toBe(true),
  );
  expect(deleted).toEqual(["Note 2"]);
  expect(screen.getByText("Note 1")).toBeTruthy();
});

test("a note that could not be deleted stays, and the question says so", async () => {
  show({
    notes: [note(1)],
    onDelete: async () => await Promise.reject(new TypeError("offline")),
  });
  const question = await askToDelete("Note 1");
  await act(async () => {
    fireEvent.click(
      question.getByRole("button", { name: messages.common.delete }),
    );
  });
  expect(await question.findByRole("alert")).toBeTruthy();
  expect(screen.getByText("Note 1")).toBeTruthy();
});
