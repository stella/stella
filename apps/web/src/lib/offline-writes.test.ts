import { MutationObserver, onlineManager } from "@tanstack/react-query";
import { afterEach, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { rejectionOf } from "@stll/property-testing/rejection";

import { createAppQueryClient } from "@/lib/react-query";

const WEB_SOURCE = path.resolve(import.meta.dir, "..");

/**
 * The writes that may wait for the connection, by the file that owns each. The
 * field that sends them closes before the answer, so a refusal would have
 * nowhere to put the text back.
 */
const WAITING_WRITES = {
  useRenameChatThread: "features/chat/hooks/use-rename-chat-thread.ts",
  useRenameEntity: "lib/workspaces/mutations/entities.ts",
  useUpdateClause: "routes/knowledge/-components/use-clause-mutations.ts",
  useUpdateContact: "lib/contacts/mutations.ts",
  useUpdateProperty: "lib/workspaces/mutations/properties.ts",
  useUpdateView: "lib/workspaces/mutations/views.ts",
  useUpdateWorkspace: "lib/workspaces/mutations.ts",
} as const;

type RenameField =
  /** The typed name stays, or comes back, when it is refused. */
  | "keeps its text"
  /** Draws the field for the files that send the name. */
  | "draws the field"
  | { hook: keyof typeof WAITING_WRITES; sentBy: string };

const MATTER_VIEW = "routes/_protected.workspaces/$workspaceId/-components";
const MATTER_MENU = {
  hook: "useUpdateWorkspace",
  sentBy: "components/workspaces/matter-context-menu.tsx",
} as const;

/** Every file with a rename field, and the write that takes its name. */
const RENAME_FIELDS: Record<string, RenameField> = {
  "components/app-sidebar.tsx": {
    hook: "useUpdateWorkspace",
    sentBy: "components/app-sidebar.tsx",
  },
  "components/breadcrumbs/pdf-breadcrumb.tsx": {
    hook: "useRenameEntity",
    sentBy: "components/breadcrumbs/pdf-breadcrumb.tsx",
  },
  "components/breadcrumbs/workspace-breadcrumb.tsx": {
    hook: "useUpdateWorkspace",
    sentBy: "components/breadcrumbs/workspace-breadcrumb.tsx",
  },
  "components/inline-edit.tsx": "draws the field",
  "components/inspector/chat-tab-panel.tsx": {
    hook: "useRenameChatThread",
    sentBy: "components/inspector/chat-tab-panel.tsx",
  },
  // A chat tab's header is drawn by the chat's own panel, listed above.
  "components/inspector/inspector-tab-header.tsx": {
    hook: "useRenameEntity",
    sentBy: "components/inspector/use-file-tab-rename.ts",
  },
  "components/references/reference-link-menu.tsx": MATTER_MENU,
  "components/sidebar-entity-row.tsx": {
    hook: "useRenameEntity",
    sentBy: "components/sidebar-entity-row.tsx",
  },
  "components/workspaces/tasks/task-name-field.tsx": "keeps its text",
  "components/workspaces/tasks/task-quick-add.tsx": "keeps its text",
  "features/chat/components/chat-title-rename.tsx": {
    hook: "useRenameChatThread",
    sentBy: "features/chat/components/chat-title-rename.tsx",
  },
  "routes/_protected.contacts/-components/editable-row.tsx": {
    hook: "useUpdateContact",
    sentBy: "routes/_protected.contacts/-components/editable-row.tsx",
  },
  "routes/_protected.workspaces/-components/matter-card.tsx": MATTER_MENU,
  "routes/_protected.workspaces/-components/matters-table.tsx": MATTER_MENU,
  [`${MATTER_VIEW}/entry-name-editor.tsx`]: "draws the field",
  [`${MATTER_VIEW}/filesystem/tree-view.tsx`]: {
    hook: "useRenameEntity",
    sentBy: `${MATTER_VIEW}/filesystem/tree-view.tsx`,
  },
  [`${MATTER_VIEW}/kanban/kanban-card.tsx`]: {
    hook: "useRenameEntity",
    sentBy: `${MATTER_VIEW}/kanban/kanban-view.tsx`,
  },
  [`${MATTER_VIEW}/kanban/kanban-column.tsx`]: {
    hook: "useUpdateProperty",
    sentBy: `${MATTER_VIEW}/kanban/kanban-view.tsx`,
  },
  [`${MATTER_VIEW}/table/entity-row-cells.tsx`]: {
    hook: "useRenameEntity",
    sentBy: `${MATTER_VIEW}/table/entity-row-host.tsx`,
  },
  [`${MATTER_VIEW}/view/view-switcher.tsx`]: {
    hook: "useUpdateView",
    sentBy: `${MATTER_VIEW}/view/view-switcher.tsx`,
  },
  "routes/_protected.workspaces/$workspaceId/-lists.page.tsx": "keeps its text",
  "routes/knowledge/-components/clause-detail.tsx": {
    hook: "useUpdateClause",
    sentBy: "routes/knowledge/-components/clause-detail.tsx",
  },
  "routes/knowledge/-components/skill-editor.tsx": "keeps its text",
  "routes/knowledge/-components/template-studio-fields.tsx": "keeps its text",
  "routes/knowledge/-member/skill-build/skill-build-files.tsx":
    "keeps its text",
};

const sources = readdirSync(WEB_SOURCE, { recursive: true, encoding: "utf-8" })
  .filter(
    (file) =>
      /\.tsx?$/u.test(file) &&
      !/\.(?:test|type-test|test-fixtures|gen)\.tsx?$/u.test(file),
  )
  .map((file) => ({
    file: file.split(path.sep).join("/"),
    text: readFileSync(path.join(WEB_SOURCE, file), "utf-8"),
  }));

const filesWith = (pattern: RegExp) =>
  sources.filter(({ text }) => pattern.test(text)).map(({ file }) => file);

afterEach(() => {
  onlineManager.setOnline(true);
});

test("the app's own query cache is the only one it creates", () => {
  // A cache made elsewhere would hold its writes back without a word.
  expect(filesWith(/\bnew QueryClient\(/u).toSorted()).toEqual([
    // Drawn by tests alone.
    "components/chat/chat-thread-dom-page.tsx",
    "lib/react-query.ts",
  ]);
});

test("a write without a connection fails at once and is not sent later", async () => {
  const client = createAppQueryClient();
  let attempts = 0;
  const failure = new TypeError("Failed to fetch");
  const write = new MutationObserver(client, {
    mutationFn: async () => {
      attempts += 1;
      return await Promise.reject<string>(failure);
    },
  });
  onlineManager.setOnline(false);
  expect(await rejectionOf(write.mutate())).toBe(failure);
  onlineManager.setOnline(true);
  await client.resumePausedMutations();
  expect(attempts).toBe(1);
  client.clear();
});

test("only the listed writes wait for the connection", () => {
  expect(sources.length).toBeGreaterThan(1000);
  // Any other value than "always" waits, a variable may.
  const waiting = sources.flatMap(({ file, text }) =>
    [...text.matchAll(/\bnetworkMode\b(?!\s*:\s*"always")/gu)].map(
      ({ index }) => {
        const hook = text
          .slice(0, index)
          .match(/(?<=\bexport const )use\w+/gu)
          ?.at(-1);
        return `${hook ?? "no hook"} in ${file}`;
      },
    ),
  );
  expect(waiting.toSorted()).toEqual(
    Object.entries(WAITING_WRITES)
      .map(([hook, file]) => `${hook} in ${file}`)
      .toSorted(),
  );
});

test("every rename field keeps its text or sends it through a write that waits", () => {
  expect(
    filesWith(
      /\buseInlineRename\(|<(?:EntryNameEditor|InlineEdit|InlineRenameInput)\b/u,
    ).toSorted(),
  ).toEqual(Object.keys(RENAME_FIELDS).toSorted());
  const senders = Object.values(RENAME_FIELDS).filter(
    (field) => typeof field !== "string",
  );
  expect(
    senders.filter(
      ({ hook, sentBy }) =>
        !sources.some(
          ({ file, text }) => file === sentBy && text.includes(`${hook}(`),
        ),
    ),
  ).toEqual([]);
});

test("a field that saves as it closes saves through the write that waits", () => {
  const closing = filesWith(/\bcommitOnUnmount\b/u).filter(
    (file) => file !== "hooks/use-inline-rename.ts",
  );
  expect(closing).toEqual([
    "routes/_protected.contacts/-components/editable-row.tsx",
  ]);
  const saving = sources.filter(({ file }) => closing.includes(file));
  expect(
    saving
      .filter(({ text }) => !text.includes("useUpdateContact("))
      .map(({ file }) => file),
  ).toEqual([]);
});
