import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";
import { sha256Hex } from "@stll/sha256/bun";

import { createSafeId } from "@/api/lib/branded-types";

import {
  applyDraftFileChanges,
  type DraftFile,
  type PublishedSkillFile,
  type SkillFileWrite,
  workingSkillFiles,
} from "./draft-files";

const PATHS = ["a.md", "b.md", "c.md", "d.md"] as const;
const pathOf = fc.constantFrom(...PATHS);
const textOf = fc.constantFrom("one", "two", "three");

const write = (path: string, content: string): SkillFileWrite => ({
  chars: content.length,
  content,
  digest: sha256Hex(content),
  original: null,
  originalSizeBytes: 0,
  path,
  sizeBytes: content.length,
  textSha256: sha256Hex(content),
});

const published = (files: Record<string, string>): PublishedSkillFile[] =>
  Object.entries(files).map(([path, content]) => {
    const {
      content: _text,
      original: _original,
      ...facts
    } = write(path, content);
    return { ...facts, id: createSafeId<"agentSkillResource">() };
  });

/** What the store reads back once the rows are saved. */
const stored = (files: readonly DraftFile[]): DraftFile[] =>
  files.map((file) =>
    file.text.type === "written"
      ? { ...file, text: { type: "stored", facts: file.text.file } }
      : file,
  );

const textByPath = (
  base: readonly PublishedSkillFile[],
  draft: readonly DraftFile[],
) =>
  Object.fromEntries(
    [...workingSkillFiles(base, draft)].map(([path, { textSha256 }]) => [
      path,
      textSha256,
    ]),
  );

const edit = fc.oneof(
  fc.record({
    type: fc.constant("write" as const),
    path: pathOf,
    text: textOf,
  }),
  fc.record({ type: fc.constant("delete" as const), path: pathOf }),
  fc.record({ type: fc.constant("move" as const), from: pathOf, to: pathOf }),
);

describe("the files of a skill draft", () => {
  test("a draft shows exactly the folder its edits describe", async () => {
    await assertProperty(
      "a draft shows exactly the folder its edits describe",
      fc.property(
        fc.dictionary(pathOf, textOf),
        fc.array(edit, { maxLength: 12 }),
        (start, edits) => {
          const base = published(start);
          const model = new Map(Object.entries(start));
          let draft: DraftFile[] = [];
          for (const step of edits) {
            if (step.type === "write") {
              model.set(step.path, step.text);
              draft = applyDraftFileChanges(base, draft, {
                files: [write(step.path, step.text)],
              });
            } else if (step.type === "delete") {
              model.delete(step.path);
              draft = applyDraftFileChanges(base, draft, {
                deletePaths: [step.path],
              });
            } else {
              const text = model.get(step.from);
              // Callers refuse a taken target and a missing source.
              if (text === undefined || model.has(step.to)) {
                continue;
              }
              model.delete(step.from);
              model.set(step.to, text);
              draft = applyDraftFileChanges(base, draft, {
                moves: [{ from: step.from, to: step.to }],
              });
            }
            draft = stored(draft);
          }
          expect(textByPath(base, draft)).toEqual(
            Object.fromEntries(
              [...model].map(([path, text]) => [path, sha256Hex(text)]),
            ),
          );
          const changed = draft.flatMap(({ resourceId }) =>
            resourceId === null ? [] : [resourceId],
          );
          expect(new Set(changed).size).toBe(changed.length);
        },
      ),
      { numRuns: 500 },
    );
  });

  test("a file put back as published leaves the draft", () => {
    const base = published({ "a.md": "one" });
    const changed = stored(
      applyDraftFileChanges(base, [], { files: [write("a.md", "two")] }),
    );
    expect(changed).toHaveLength(1);
    expect(
      applyDraftFileChanges(base, changed, { files: [write("a.md", "one")] }),
    ).toEqual([]);
  });

  test("a deleted file written again keeps its id", () => {
    const base = published({ "a.md": "one" });
    const deleted = applyDraftFileChanges(base, [], { deletePaths: ["a.md"] });
    const written = applyDraftFileChanges(base, deleted, {
      files: [write("a.md", "two")],
    });
    expect(written.map(({ resourceId }) => resourceId)).toEqual(
      base.map(({ id }) => id),
    );
  });

  test("two files may trade paths in one call", () => {
    const base = published({ "a.md": "one", "b.md": "two" });
    const draft = applyDraftFileChanges(base, [], {
      moves: [
        { from: "a.md", to: "b.md" },
        { from: "b.md", to: "a.md" },
      ],
    });
    expect(textByPath(base, draft)).toEqual({
      "a.md": sha256Hex("two"),
      "b.md": sha256Hex("one"),
    });
  });
});
