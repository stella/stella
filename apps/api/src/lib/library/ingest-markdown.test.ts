import { expect, test } from "bun:test";

import { LIBRARY_MARKDOWN_MAX_BYTES } from "@stll/api-contract/library-markdown";
import { MARKDOWN_MIME_TYPE } from "@stll/api-contract/mime-types";

import { testScannedFile } from "@/api/tests/helpers/scanned-file";

import { deriveLibraryFileMetadata } from "./derive-metadata";
import { ingestMarkdownBook, parseMarkdownBook } from "./ingest-markdown";

const BOOK = `---
title: Zákon o fiktivních lodích
author:
  - Jana Vymyšlená
edition: 2. vydání
issued: 2025
language: cs
law-as-of: 2025-07-01
comments-on: https://www.e-sbirka.cz/eli/cz/sb/2012/999
shelf: { deep: [1] }
---

Úvodní slovo.

# § 1 Plavidla

Plavidlo je loď.[^a] Viz [§ 2](https://www.e-sbirka.cz/eli/cz/sb/2012/999#par_2).

# § 2 Posádka

Posádka má kapitána.

[^a]: Srov. <https://www.e-sbirka.cz/eli/cz/sb/2012/998>.
[^b]: Nikde nepoužito.
`;

const fileOf = (text: string) =>
  testScannedFile({
    bytes: new TextEncoder().encode(text).buffer,
    mimeType: MARKDOWN_MIME_TYPE,
  });

test("a book in Markdown becomes sections with their notes and stated links", async () => {
  const book = (await ingestMarkdownBook(fileOf(BOOK))).unwrap();
  expect(
    book.sections.map(({ title, notes, stated }) => ({
      title,
      notes: notes.map(({ label }) => label),
      links: stated.links.map(({ text, line }) => ({ text, line })),
    })),
  ).toEqual([
    { title: "Zákon o fiktivních lodích", notes: [], links: [] },
    {
      title: "§ 1 Plavidla",
      notes: ["1"],
      links: [
        { text: "§ 2", line: 17 },
        { text: "https://www.e-sbirka.cz/eli/cz/sb/2012/998", line: 23 },
      ],
    },
    { title: "§ 2 Posádka", notes: [], links: [] },
  ]);
  expect(book.toc.map(({ title }) => title)).toHaveLength(3);
  expect(book.completenessManifest).toMatchObject({
    sourceFormat: "markdown",
    footnoteCount: 1,
    truncated: false,
    warnings: [expect.stringContaining("1 note(s)")],
  });
});

test("a file with no text is refused", async () => {
  for (const text of ["---\ntitle: Nic\n---\n\n", "PK\0\0data"]) {
    const read = await ingestMarkdownBook(fileOf(text));
    expect(read.isErr()).toBe(true);
  }
});

test("a file saved in a legacy charset keeps its letters", async () => {
  const bytes = Uint8Array.from([
    ...new TextEncoder().encode("# "),
    // `Žlutý kůň přeběhl louku` in windows-1250.
    ...[0x8e, 0x6c, 0x75, 0x74, 0xfd, 0x20, 0x6b, 0xf9, 0xf2, 0x20, 0x70, 0xf8],
    ...[0x65, 0x62, 0xec, 0x68, 0x6c, 0x20, 0x6c, 0x6f, 0x75, 0x6b, 0x75],
  ]);
  const book = await ingestMarkdownBook(
    testScannedFile({ bytes: bytes.buffer, mimeType: MARKDOWN_MIME_TYPE }),
  );
  expect(book.unwrap().sections.map(({ title }) => title)).toEqual([
    "Žlutý kůň přeběhl louku",
  ]);
});

const describe = async (text: string) => {
  const bytes = new TextEncoder().encode(text);
  const markdown = (await parseMarkdownBook(fileOf(text))).unwrap();
  return deriveLibraryFileMetadata({
    filename: "lode.md",
    format: "markdown",
    sha256Hex: "0".repeat(64),
    byteSize: bytes.byteLength,
    bytes,
    openingText: markdown.openingText,
    markdown,
  });
};

test("what the author states in front matter describes the book", async () => {
  expect(await describe(BOOK)).toMatchObject({
    title: { value: "Zákon o fiktivních lodích", source: "front_matter" },
    authors: { value: ["Jana Vymyšlená"], source: "front_matter" },
    editionLabel: { value: "2. vydání", source: "front_matter" },
    publicationYear: { value: 2025, source: "front_matter" },
    language: { value: "cs" },
    primaryActEli: { source: "front_matter" },
    jurisdiction: { value: "CZE", source: "front_matter" },
    lawAsOf: { type: "day", day: "2025-07-01" },
    frontMatterProblems: [],
  });
});

test("fields that cannot be used are named with their line and replaced by no guess", async () => {
  const cited = "Podle § 1 zákona č. 998/2012 Sb. a § 2 zákona č. 998/2012 Sb.";
  const unreadable = await describe(
    `---\ntitle: Kniha\nlaw-as-of: léto 2025\ncomments-on: sbírka\n---\n\n${cited}\n`,
  );
  expect(unreadable).toMatchObject({
    title: { value: "Kniha" },
    lawAsOf: { type: "unreadable" },
    commentsOn: { type: "unreadable" },
    primaryActEli: null,
    frontMatterProblems: [
      { field: "law-as-of", line: 3 },
      { field: "comments-on", line: 4 },
    ],
  });
  expect(await describe(`${cited}\n`)).toMatchObject({
    primaryActEli: { source: "citation_scan" },
  });
});

test("an example set as code does not decide the act of a book", async () => {
  const example = "§ 1 zákona č. 998/2012 Sb. a § 2 zákona č. 998/2012 Sb.";
  expect(
    await describe(
      `# Kniha\n\nPište \`${example}\`.\n\n~~~\n${example}\n~~~\n`,
    ),
  ).toMatchObject({ primaryActEli: null });
  expect(await describe(`# Kniha \`${example}\`\n\nText.\n`)).toMatchObject({
    title: { value: `Kniha \`${example}\`` },
    primaryActEli: null,
  });
});

test("an empty comments-on leaves the act open, whatever the text cites", async () => {
  expect(
    await describe(
      "---\ncomments-on:\n---\n\nPodle § 1 zákona č. 998/2012 Sb. a § 2 zákona č. 998/2012 Sb.\n",
    ),
  ).toMatchObject({
    commentsOn: { type: "unreadable" },
    primaryActEli: null,
    frontMatterProblems: [{ field: "comments-on", line: 2 }],
  });
});

test("text between two rules stays in the book unless it is front matter", async () => {
  const textOf = async (source: string) =>
    (await ingestMarkdownBook(fileOf(source)))
      .unwrap()
      .sections.map(({ plainText }) => plainText)
      .join("\n");
  for (const kept of [
    "Motto celé knihy.",
    "Motto: celé knihy",
    "title: [neuzavřeno",
  ]) {
    expect(await textOf(`---\n${kept}\n---\n\nText.`)).toContain(kept);
  }
  expect(await textOf("---\ntitle: Kniha\n---\n\nText.")).not.toContain(
    "title",
  );
});

// timeout: parses 5 MB of text in the extraction worker.
test("a book of the largest size is read within the bounded worker", async () => {
  const line = "Vymyšlená věta o ničem.\n\n";
  const size = new TextEncoder().encode(line).byteLength;
  const text = line.repeat(Math.floor(LIBRARY_MARKDOWN_MAX_BYTES / size));
  expect((await ingestMarkdownBook(fileOf(text))).isOk()).toBe(true);
}, 60_000);
