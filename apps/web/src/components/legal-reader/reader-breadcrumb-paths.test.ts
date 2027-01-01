import { expect, test } from "bun:test";

import { headingPathsByAnchor } from "@stll/legal-ast";
import type { Block } from "@stll/legal-ast/document-ast";
import { IMAGE_PLACEHOLDER, OBJECT_SIGN } from "@stll/legal-ast/inline";
import { textGapInline } from "@stll/legal-ast/text-gap";

import { readerBreadcrumbPaths } from "./reader-breadcrumb-paths";
import type { ReaderDocumentKind } from "./reader-breadcrumb-paths";

const blocks = [
  {
    id: "intro",
    anchorId: "intro",
    type: "paragraph",
    plainText: "Introduction",
    inlines: [{ type: "text", text: "Introduction" }],
  },
  {
    id: "root",
    anchorId: "root",
    type: "heading",
    level: 1,
    plainText: "Odůvodnění",
    inlines: [{ type: "text", text: "Odůvodnění" }],
  },
  {
    id: "first",
    anchorId: "first",
    type: "heading",
    level: 2,
    plainText: "Posouzení",
    inlines: [{ type: "text", text: "Posouzení" }],
  },
  {
    id: "first-text",
    anchorId: "first-text",
    type: "paragraph",
    plainText: "First",
    inlines: [{ type: "text", text: "First" }],
  },
  {
    id: "second",
    anchorId: "second",
    type: "heading",
    level: 2,
    plainText: "Posouzení",
    inlines: [{ type: "text", text: "Posouzení" }],
  },
  {
    id: "second-text",
    anchorId: "second-text",
    type: "paragraph",
    plainText: "Second",
    inlines: [{ type: "text", text: "Second" }],
  },
] as const satisfies readonly Block[];

test("reader breadcrumb titles equal the shared passage paths at every anchor", () => {
  const shared = headingPathsByAnchor(blocks);
  const { paths, headings } = readerBreadcrumbPaths(blocks, "decision");
  expect([...paths.keys()]).toEqual([...shared.keys()]);
  for (const [anchorId, path] of paths) {
    const block = blocks.find((value) => value.anchorId === anchorId);
    const ancestors = shared.get(anchorId);
    if (ancestors === undefined) {
      throw new Error(`Shared path missing for ${anchorId}`);
    }
    expect(path).toEqual(
      block?.type === "heading"
        ? [...ancestors, { anchorId, title: block.plainText }]
        : ancestors,
    );
    for (const segment of path) {
      expect(headings).toContainEqual(segment);
    }
  }
});

test("reader breadcrumb binds repeated sibling titles to their own jump anchors", () => {
  const { paths } = readerBreadcrumbPaths(blocks, "decision");
  expect(paths.get("intro")).toEqual([]);
  expect(paths.get("first-text")?.map(({ anchorId }) => anchorId)).toEqual([
    "root",
    "first",
  ]);
  expect(paths.get("second-text")?.map(({ anchorId }) => anchorId)).toEqual([
    "root",
    "second",
  ]);
});

test("reader breadcrumb marks only known gaps with an ellipsis and preserves other signs", () => {
  const sample: readonly Block[] = [
    {
      id: "h-gap",
      anchorId: "h-gap",
      type: "heading",
      level: 1,
      plainText: `Part I ${OBJECT_SIGN}`,
      inlines: [
        { type: "text", text: "Part I " },
        textGapInline({ kind: "table" }),
      ],
    },
    {
      id: "h-img",
      anchorId: "h-img",
      type: "heading",
      level: 2,
      plainText: `§ 1 ${OBJECT_SIGN}`,
      inlines: [{ type: "text", text: "§ 1 " }, IMAGE_PLACEHOLDER],
    },
    {
      id: "p-1",
      anchorId: "p-1",
      type: "paragraph",
      plainText: "Body",
      inlines: [{ type: "text", text: "Body" }],
    },
  ];
  const { headings, paths } = readerBreadcrumbPaths(sample, "law");
  expect(headings.map(({ title }) => title)).toEqual([
    "Part I […]",
    `§ 1 ${OBJECT_SIGN}`,
  ]);
  expect(paths.get("p-1")?.map(({ title }) => title)).toEqual([
    "Part I […]",
    `§ 1 ${OBJECT_SIGN}`,
  ]);
});

test("a passage keeps the heading above it when a later heading shares its anchor", () => {
  const part = (title: string): Block => ({
    id: title,
    anchorId: "part",
    type: "heading",
    level: 1,
    plainText: title,
    inlines: [{ type: "text", text: title }],
  });
  const body = (anchorId: string): Block => ({
    id: anchorId,
    anchorId,
    type: "paragraph",
    plainText: "Body",
    inlines: [{ type: "text", text: "Body" }],
  });
  const { paths } = readerBreadcrumbPaths(
    [part("Part I"), body("p-1"), part("Part II"), body("p-2")],
    "law",
  );
  expect(paths.get("p-1")).toEqual([{ anchorId: "part", title: "Part I" }]);
  expect(paths.get("p-2")).toEqual([{ anchorId: "part", title: "Part II" }]);
});

test("a raised number stands apart in a law's path and keeps the stored text elsewhere", () => {
  const raised: readonly Block[] = [
    {
      id: "rate",
      anchorId: "rate",
      type: "heading",
      level: 1,
      plainText: "Sazba 100,25",
      inlines: [
        { type: "text", text: "Sazba 10" },
        { type: "superscript", children: [{ type: "text", text: "0,25" }] },
      ],
    },
  ];
  const titleFor = (kind: ReaderDocumentKind) =>
    readerBreadcrumbPaths(raised, kind).headings.at(0)?.title;
  expect(titleFor("law")).toBe("Sazba 10^0,25");
  expect(titleFor("decision")).toBe("Sazba 100,25");
  expect(titleFor("library")).toBe("Sazba 100,25");
});
