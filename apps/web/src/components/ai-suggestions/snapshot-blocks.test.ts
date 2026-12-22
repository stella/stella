import { expect, test } from "bun:test";

import { createFolioAIEditSnapshot } from "@stll/folio-core/ai-edits";
import { schema } from "@stll/folio-core/prosemirror";

import {
  snapshotPreconditionFailed,
  withBlockContentHashes,
} from "./snapshot-blocks";

test("editable snapshots preserve text and hashes while excluding read-only carriers", () => {
  const snapshot = createFolioAIEditSnapshot(
    schema.node("doc", undefined, [
      schema.node("paragraph", { paraId: "A1" }, [
        schema.text("Keep these words"),
      ]),
    ]),
  );
  const blocks = withBlockContentHashes({
    ...snapshot,
    blocks: [
      ...snapshot.blocks,
      {
        id: "opaque",
        kind: "diagnostic",
        text: "Unsupported content",
        diagnostic: { type: "opaqueCarrier", carrier: "customXml" },
      },
    ],
  });
  expect(blocks).toHaveLength(1);
  expect(blocks.at(0)).toMatchObject({
    id: "A1",
    kind: "paragraph",
    text: "Keep these words",
    blockContentHash: snapshot.anchors["A1"]?.contentHash,
  });
});

test("review refuses a changed link destination even when the displayed text is identical", () => {
  const snapshot = (href: string) =>
    createFolioAIEditSnapshot(
      schema.node("doc", undefined, [
        schema.node("paragraph", { paraId: "A1" }, [
          schema.text("Annex", [schema.mark("hyperlink", { href })]),
        ]),
      ]),
    );
  const original = snapshot("https://example.org/a");
  const block = withBlockContentHashes(original).at(0);
  if (!block || !("blockContentHash" in block) || !block.blockContentHash) {
    expect.unreachable("The editable link must carry its precondition");
  }
  const operation = {
    type: "replaceBlock",
    id: "rename",
    blockId: block.id,
    text: "Exhibit",
    precondition: { blockContentHash: block.blockContentHash },
  } as const;
  const fresh = snapshot("https://example.org/a");
  const redirected = snapshot("https://example.org/b");
  expect(redirected.blocks.at(0)?.text).toBe("Annex");
  expect(snapshotPreconditionFailed(operation, fresh.anchors)).toBe(false);
  expect(snapshotPreconditionFailed(operation, redirected.anchors)).toBe(true);
});
