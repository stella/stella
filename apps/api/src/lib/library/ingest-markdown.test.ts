import { expect, test } from "bun:test";

import { MARKDOWN_MIME_TYPE } from "@stll/api-contract/mime-types";

import { testScannedFile } from "@/api/tests/helpers/scanned-file";

import { deriveLibraryFileMetadata } from "./derive-metadata";
import { ingestMarkdownBook } from "./ingest-markdown";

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
    book.sections.map(({ title, notes, statedLinks }) => ({
      title,
      notes: notes.map(({ label }) => label),
      links: statedLinks?.map(({ text, line }) => ({ text, line })),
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
  const read = await ingestMarkdownBook(fileOf("---\ntitle: Nic\n---\n\n"));
  expect(read.isErr()).toBe(true);
});

test("what the author states in front matter describes the book", () => {
  const bytes = new TextEncoder().encode(BOOK);
  const derived = deriveLibraryFileMetadata({
    filename: "lode.md",
    format: "markdown",
    sha256Hex: "0".repeat(64),
    byteSize: bytes.byteLength,
    bytes,
    openingText: "Úvodní slovo.",
  });
  expect(derived).toMatchObject({
    title: { value: "Zákon o fiktivních lodích", source: "front_matter" },
    authors: { value: ["Jana Vymyšlená"], source: "front_matter" },
    editionLabel: { value: "2. vydání", source: "front_matter" },
    publicationYear: { value: 2025, source: "front_matter" },
    language: { value: "cs" },
    primaryActEli: { source: "front_matter" },
    jurisdiction: { value: "CZE", source: "front_matter" },
    lawAsOf: "2025-07-01",
  });
});
