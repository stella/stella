import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { SkillEditAccess } from "@/components/inspector/skill-history/skill-history.logic";
import messages from "@/i18n/langs/en.json";

import type { SkillPathMove } from "./skill-tree-paths.logic";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
Object.assign(document, {
  execCommand: () => false,
  queryCommandEnabled: () => false,
  queryCommandSupported: () => false,
  queryCommandState: () => false,
  queryCommandValue: () => "",
});
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });
const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const { useState } = await import("react");
const { IntlProvider } = await import("use-intl");
const { useFileTreeSelection } =
  await import("@/components/file-tree/use-file-tree-selection");
const { visibleFileTreeIds } = await import("@/components/file-tree/file-tree");
const { skillFileNodes } =
  await import("@/components/skill-changes/skill-file-nodes");
const { SkillFileTree } = await import("./skill-editor");

afterEach(cleanup);
afterAll(async () => await unregisterDomEnvironment());

const resources = [
  "references/appeal/admissibility.md",
  "references/appeal/deadlines.md",
  "references/appeal/evidence.md",
  "templates/brief.md",
].map((path, index) => ({
  id: `019a0000-0000-7000-8000-00000000010${index}`,
  path,
  content: "",
  sizeBytes: 0,
}));

const mount = (access: SkillEditAccess = "content") => {
  const move = mock(
    (_files: SkillPathMove[], _folders: SkillPathMove[]) => undefined,
  );
  const upload = mock(() => undefined);
  const onSelect = mock(() => undefined);
  const onDeleteFiles = mock(
    (_files: string[], _folders: string[]) => undefined,
  );
  const archive = mock(() => undefined);
  const nodes = skillFileNodes(resources, [], "en");

  const orderedIds = visibleFileTreeIds(
    nodes,
    new Set(["references", "references/appeal", "templates"]),
  );

  function ContextTree() {
    const selection = useFileTreeSelection(orderedIds);
    const [renaming, setRenaming] = useState<string | null>(null);
    const [renameValue, setRenameValue] = useState("");
    return (
      <SkillFileTree
        access={access}
        expandedIds={new Set(["references", "references/appeal", "templates"])}
        createPending={false}
        deletePending={false}
        nodes={nodes}
        onCancelFolderRename={() => setRenaming(null)}
        onCancelRename={() => undefined}
        onCreateFile={() => true}
        onCreateFolder={() => undefined}
        onDeleteFiles={onDeleteFiles}
        onSelect={onSelect}
        onStartFolderRename={(path) => {
          setRenaming(path);
          setRenameValue(path.split("/").at(-1) ?? path);
        }}
        onStartRename={() => undefined}
        onToggleCollapsed={() => undefined}
        operations={{
          skillId: "019a0000-0000-7000-8000-000000000111",
          state: "draft",
          upload,
          move,
          archive,
          downloading: false,
          selected: null,
          toggle: () => undefined,
          replace: () => undefined,
          replacing: false,
        }}
        renamePending={false}
        renameValue={renameValue}
        renamingFolderPath={renaming}
        renamingResourceId={null}
        resources={resources}
        changedFiles={[]}
        selected={null}
        selection={selection}
        setRenameValue={setRenameValue}
      />
    );
  }
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <ContextTree />
    </IntlProvider>,
  );
  return { move, upload, onSelect, onDeleteFiles, archive };
};

const row = (name: string) => screen.getByRole("button", { name });

const drop = (from: string | File, target: HTMLElement) => {
  const files = typeof from === "string" ? [] : [from];
  const dataTransfer = {
    types: files.length ? ["Files"] : [],
    items: files.map((file) => ({
      kind: "file",
      type: file.type,
      getAsFile: () => file,
    })),
    files,
    getData: () => "",
    setData: () => undefined,
    setDragImage: () => undefined,
    dropEffect: "none",
    effectAllowed: "all",
  };
  const dispatch = (type: string, element: Element) => {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperties(event, {
      dataTransfer: { value: dataTransfer },
      relatedTarget: { value: null },
      clientX: { value: 1 },
      clientY: { value: 1 },
    });
    act(() => {
      element.dispatchEvent(event);
    });
  };
  const source =
    typeof from === "string" ? row(from).closest('[draggable="true"]') : null;
  if (typeof from === "string") {
    if (!source) {
      throw new Error(`Missing drag source for ${from}`);
    }
    dispatch("dragstart", source);
  }
  dispatch("dragenter", target);
  dispatch("dragover", target);
  dispatch("drop", target);
  if (source) {
    dispatch("dragend", source);
  }
};

test("dragging a non-contiguous selection moves only the selected files together", () => {
  const { move, onSelect } = mount();
  fireEvent.click(row("admissibility.md"));
  fireEvent.click(row("evidence.md"), { metaKey: true });
  expect(onSelect).toHaveBeenCalledTimes(1);
  expect(row("admissibility.md").getAttribute("aria-pressed")).toBe("true");
  expect(row("deadlines.md").getAttribute("aria-pressed")).toBe("false");
  expect(row("evidence.md").getAttribute("aria-pressed")).toBe("true");
  drop("evidence.md", row("templates"));
  expect(move.mock.calls).toEqual([
    [
      [
        {
          oldPath: "references/appeal/admissibility.md",
          newPath: "templates/admissibility.md",
        },
        {
          oldPath: "references/appeal/evidence.md",
          newPath: "templates/evidence.md",
        },
      ],
      [],
    ],
  ]);
});

test("Shift+M moves the visible range to the root, including the middle file", async () => {
  const { move } = mount();
  fireEvent.click(row("admissibility.md"));
  fireEvent.click(row("evidence.md"), { shiftKey: true });
  fireEvent.keyDown(row("evidence.md"), { key: "M", shiftKey: true });
  const dialog = await screen.findByRole("dialog", {
    name: messages.common.moveTo,
  });
  fireEvent.click(
    within(dialog).getByRole("button", {
      name: messages.workspaces.copyToMatter.rootFolder,
    }),
  );
  expect(move.mock.calls).toEqual([
    [
      [
        {
          oldPath: "references/appeal/admissibility.md",
          newPath: "admissibility.md",
        },
        { oldPath: "references/appeal/deadlines.md", newPath: "deadlines.md" },
        { oldPath: "references/appeal/evidence.md", newPath: "evidence.md" },
      ],
      [],
    ],
  ]);
});

test("dragging a folder preserves the relative paths of its descendants", () => {
  const { move } = mount();
  drop("appeal", row("templates"));
  expect(move.mock.calls).toEqual([
    [
      [
        {
          oldPath: "references/appeal/admissibility.md",
          newPath: "templates/appeal/admissibility.md",
        },
        {
          oldPath: "references/appeal/deadlines.md",
          newPath: "templates/appeal/deadlines.md",
        },
        {
          oldPath: "references/appeal/evidence.md",
          newPath: "templates/appeal/evidence.md",
        },
      ],
      [{ oldPath: "references/appeal", newPath: "templates/appeal" }],
    ],
  ]);
});

test("a desktop drop routes the file to the nested target exactly once", async () => {
  const { upload, move } = mount();
  const file = new File(["Filing date"], "dates.md");
  drop(file, row("appeal"));
  await waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
  expect(upload).toHaveBeenCalledWith([file], "references/appeal");
  expect(move).not.toHaveBeenCalled();
});

test("F2 edits the folder name inline and commits descendants in one move", () => {
  const { move } = mount();
  fireEvent.keyDown(row("appeal"), { key: "F2" });
  const input = screen.getByRole("textbox");
  fireEvent.change(input, { target: { value: "review" } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(move.mock.calls).toEqual([
    [
      [
        {
          oldPath: "references/appeal/admissibility.md",
          newPath: "references/review/admissibility.md",
        },
        {
          oldPath: "references/appeal/deadlines.md",
          newPath: "references/review/deadlines.md",
        },
        {
          oldPath: "references/appeal/evidence.md",
          newPath: "references/review/evidence.md",
        },
      ],
      [{ oldPath: "references/appeal", newPath: "references/review" }],
    ],
  ]);
});

test("deleting a folder and one selected child requires confirmation and deletes each file once", async () => {
  const { onDeleteFiles } = mount();
  fireEvent.click(row("appeal"), { metaKey: true });
  fireEvent.click(row("evidence.md"), { metaKey: true });
  fireEvent.keyDown(row("evidence.md"), { key: "Delete" });
  const dialog = await screen.findByRole("alertdialog");
  expect(onDeleteFiles).not.toHaveBeenCalled();
  fireEvent.click(
    within(dialog).getByRole("button", { name: messages.common.delete }),
  );
  expect(onDeleteFiles.mock.calls).toEqual([
    [
      [
        "references/appeal/admissibility.md",
        "references/appeal/deadlines.md",
        "references/appeal/evidence.md",
      ],
      ["references/appeal"],
    ],
  ]);
});

test.each([{ access: "none" }, { access: "enablement" }] as const)(
  "access %s keeps folder download, withholding drag and edit actions",
  async ({ access }) => {
    const { archive, move, onDeleteFiles } = mount(access);
    expect(document.querySelector('[draggable="true"]')).toBeNull();
    const folder = row("appeal");
    fireEvent.keyDown(folder, { key: "M", shiftKey: true });
    fireEvent.keyDown(folder, { key: "Delete" });
    fireEvent.keyDown(folder, { key: "F2" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    fireEvent.contextMenu(folder);
    fireEvent.click(
      await screen.findByRole("menuitem", { name: messages.common.download }),
    );
    expect(archive).toHaveBeenCalledWith({ folder: "references/appeal" });
    expect(move).not.toHaveBeenCalled();
    expect(onDeleteFiles).not.toHaveBeenCalled();
  },
);
