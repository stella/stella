import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import type { FolioAIBlock } from "@stll/folio-react";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/workspaces" });

const { cleanup, renderHook, waitFor } = await import("@testing-library/react");
const { useFolioDocumentBlocks } =
  await import("@/components/ai-suggestions/use-folio-document-blocks");

afterEach(cleanup);
afterAll(async () => {
  await unregisterDomEnvironment();
});

// The editor's read, told apart from the hook's own empty value by identity.
const blocks: FolioAIBlock[] = [];

const fakeEditorRef = () => {
  let snapshots = 0;
  const editor = {
    createAIEditSnapshot: () => {
      snapshots += 1;
      return { blocks };
    },
    ensureEditorView: () => undefined,
  };
  return { ref: { current: editor }, snapshots: () => snapshots };
};

test("blocks are read from the editor, and dropped in the render that disables the read", async () => {
  const editor = fakeEditorRef();
  const renders: (readonly FolioAIBlock[])[] = [];
  const { result, rerender } = renderHook(
    ({ enabled }: { enabled: boolean }) => {
      const value = useFolioDocumentBlocks(
        editor.ref,
        enabled ? "document" : null,
      );
      renders.push(value);
      return value;
    },
    { initialProps: { enabled: true } },
  );
  await waitFor(() => {
    expect(result.current).toBe(blocks);
  });

  renders.length = 0;
  rerender({ enabled: false });
  // No render after the switch shows the previous read.
  expect(renders.length).toBeGreaterThan(0);
  expect(renders.some((value) => value === blocks)).toBe(false);

  const readsBefore = editor.snapshots();
  rerender({ enabled: true });
  expect(result.current).not.toBe(blocks);
  await waitFor(() => {
    expect(result.current).toBe(blocks);
  });
  expect(editor.snapshots()).toBe(readsBefore + 1);
});

test.each([
  { source: "b", replaceRef: false },
  { source: "a", replaceRef: true },
  { source: "b", replaceRef: true },
])(
  "switching active reviews with %j clears the previous document before a new read",
  async ({ source: nextSource, replaceRef }) => {
    const editorFor = (id: string) => ({
      ensureEditorView: () => undefined,
      createAIEditSnapshot: () => ({
        blocks: [
          {
            id,
            text: id,
            kind: "paragraph",
            statedNumbering: { kind: "inherit" },
          },
        ] satisfies FolioAIBlock[],
      }),
    });
    const first = { current: editorFor("first") };
    const renders: string[][] = [];
    const { result, rerender } = renderHook(
      ({ source, ref }: { source: string; ref: typeof first }) => {
        const ids = useFolioDocumentBlocks(ref, source).map(
          (block) => block.id,
        );
        renders.push(ids);
        return ids;
      },
      { initialProps: { source: "a", ref: first } },
    );
    await waitFor(() => expect(result.current).toEqual(["first"]));
    renders.length = 0;
    const ref = replaceRef ? { ...first } : first;
    ref.current = editorFor("second");
    rerender({ source: nextSource, ref });
    expect(renders.flat()).not.toContain("first");
    await waitFor(() => expect(result.current).toEqual(["second"]));
  },
);

test("returning before a replacement editor answers starts a fresh read", async () => {
  const first = fakeEditorRef();
  const replacement = fakeEditorRef();
  const { result, rerender } = renderHook(
    ({ ref }: { ref: typeof first.ref }) => useFolioDocumentBlocks(ref, "a"),
    { initialProps: { ref: first.ref } },
  );
  await waitFor(() => expect(result.current).toBe(blocks));
  rerender({ ref: replacement.ref });
  rerender({ ref: first.ref });
  expect(result.current).not.toBe(blocks);
  await waitFor(() => expect(result.current).toBe(blocks));
  expect(first.snapshots()).toBe(2);
});
