import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import path from "node:path";

import { RECOGNISED_DOCUMENT_FORMATS } from "@stll/api-contract/document-format";
import { assertProperty } from "@stll/property-testing";

import {
  documentFileName,
  documentNameForFile,
  fileExtensionOf,
} from "@/api/lib/entities/document-file-name";
import { MAX_FILENAME_LENGTH } from "@/api/lib/sanitize-filename";
import { extensionOf } from "@/api/lib/uploads/document-naming/document-naming.logic";

const API_SRC = path.resolve(import.meta.dir, "../..");

describe("fileExtensionOf", () => {
  test.each([
    ["scan.PDF", "application/pdf", ".PDF"],
    ["scan", "application/pdf", ".pdf"],
    ["scan v1.2", "application/pdf", ".pdf"],
    ["Budget.2027", "application/pdf", ".pdf"],
    ["scan v1.2", "application/octet-stream", ""],
    ["bundle", "application/zip", ""],
    // Any other ending of its own comes first, known or not.
    ["app.log", "text/plain", ".log"],
    ["Site.dwg", "application/octet-stream", ".dwg"],
    ["backup.7z", "application/octet-stream", ".7z"],
  ])("%s stored as %s counts as %p", (fileName, mimeType, extension) => {
    expect(fileExtensionOf({ fileName, mimeType })).toBe(extension);
  });
});

describe("documentFileName", () => {
  test.each([
    ["Lease.docx", ".docx", "Lease.docx"],
    ["Lease.DOCX", ".docx", "Lease.DOCX"],
    ["Lease", ".docx", "Lease.docx"],
    ["Smlouva č. 5", ".pdf", "Smlouva č. 5.pdf"],
    ["Lease v1.2", ".docx", "Lease v1.2.docx"],
    ["Site plan.dwg", ".dwg", "Site plan.dwg"],
    ["Lease", "", "Lease"],
    // A name that states a format is taken as it was written.
    ["Notes.md", ".docx", "Notes.md"],
    ["Lease/annex.pdf", ".pdf", "Lease_annex.pdf"],
  ])("%s with a %s file is stored as %s", (name, extension, expected) => {
    expect(String(documentFileName(name, extension))).toBe(expected);
  });

  test("a name cut to the longest stored length keeps its extension", () => {
    const name = documentNameForFile({
      name: `${"a".repeat(251)}.pdf`,
      previousExtension: ".pdf",
      extension: ".docx",
    });
    expect(String(documentFileName(name, ".docx"))).toBe(
      `${"a".repeat(250)}.docx`,
    );
  });

  test("document-file-name-keeps-its-extension", async () => {
    await assertProperty(
      "document-file-name-keeps-its-extension",
      fc.property(
        fc.string({ maxLength: 2 * MAX_FILENAME_LENGTH, size: "max" }),
        fc.constantFrom(".docx", ".pdf", ".txt", ".dwg"),
        fc.boolean(),
        (stem, extension, named) => {
          const stored = String(
            documentFileName(named ? `${stem}${extension}` : stem, extension),
          );
          expect(stored.length).toBeLessThanOrEqual(MAX_FILENAME_LENGTH);
          expect(extensionOf(stored)).not.toBe("");
          if (named) {
            expect(stored.endsWith(extension)).toBe(true);
          }
        },
      ),
    );
  });
});

describe("documentNameForFile", () => {
  test.each([
    ["Lease.docx", ".docx", ".docx", "Lease.docx"],
    ["Lease.DOCX", ".docx", ".docx", "Lease.DOCX"],
    ["Lease.docx", ".docx", ".pdf", "Lease.pdf"],
    ["Site plan.dwg", ".dwg", ".pdf", "Site plan.pdf"],
    // Two extensions of one format.
    ["Photo.jpeg", ".jpeg", ".jpg", "Photo.jpeg"],
    ["Photo.JPG", ".jpg", ".jpeg", "Photo.JPG"],
    // The name and the file it replaces already disagreed.
    ["Lease.docx", ".pdf", ".pdf", "Lease.pdf"],
    ["Lease", ".docx", ".pdf", "Lease"],
    ["Lease v1.2", ".docx", ".pdf", "Lease v1.2"],
    ["Lease.docx", ".docx", "", "Lease.docx"],
  ])(
    "%s replacing a %s file with a %s file is named %s",
    (name, previousExtension, extension, expected) => {
      expect(documentNameForFile({ name, previousExtension, extension })).toBe(
        expected,
      );
    },
  );

  test("document-name-stays-within-one-format", async () => {
    const extensions = fc.constantFrom(
      ...RECOGNISED_DOCUMENT_FORMATS.map((format) => format.extensions).filter(
        (group) => group.length > 0,
      ),
    );
    await assertProperty(
      "document-name-stays-within-one-format",
      fc.property(
        fc.string({ minLength: 1, maxLength: 40 }),
        extensions.chain((group) =>
          fc.record({
            named: fc.constantFrom(...group),
            previousExtension: fc.constantFrom(...group),
            extension: fc.constantFrom(...group),
          }),
        ),
        (stem, { named, previousExtension, extension }) => {
          const name = `${stem}${named}`;
          expect(
            documentNameForFile({ name, previousExtension, extension }),
          ).toBe(name);
        },
      ),
    );
  });

  test("document-name-settles-in-one-step", async () => {
    const stem = fc.string({ minLength: 1, maxLength: 40 });
    const ending = fc.constantFrom(
      ...RECOGNISED_DOCUMENT_FORMATS.flatMap(({ extensions }) => extensions),
      ".dwg",
      ".2",
      ".2027",
      "",
    );
    const mimeType = fc.constantFrom(
      ...RECOGNISED_DOCUMENT_FORMATS.flatMap(({ mimeTypes }) => mimeTypes),
      "application/octet-stream",
    );
    const file = fc.record({ stem, ending, mimeType }).map((parts) => ({
      fileName: `${parts.stem}${parts.ending}`,
      mimeType: parts.mimeType,
    }));
    await assertProperty(
      "document-name-settles-in-one-step",
      fc.property(
        stem,
        ending,
        file,
        file,
        (nameStem, named, previousFile, nextFile) => {
          const next = fileExtensionOf(nextFile);
          expect(next).not.toMatch(/^\.\d+$/u);
          const once = documentNameForFile({
            name: `${nameStem}${named}`,
            previousExtension: fileExtensionOf(previousFile),
            extension: next,
          });
          expect(
            documentNameForFile({
              name: once,
              previousExtension: next,
              extension: next,
            }),
          ).toBe(once);
        },
      ),
    );
  });
});

/** The files that write a new entity with its first version, under one name. */
const FIRST_VERSION_WRITERS = new Set([
  "handlers/entities/clip.ts",
  "handlers/entities/create.ts",
  "handlers/entities/upload.ts",
  "lib/entities/create-from-buffer.ts",
  "lib/entity-versions/insert-entity-batch.ts",
  "lib/infosoud/agenda-import.ts",
  "lib/tasks/create-task-entity.ts",
  "lib/uploads/entity-create.ts",
]);

const MOVES_CURRENT_VERSION_RE =
  /\.update\(entities\)\s*\.set\(\{[^;]*?\bcurrentVersionId\b/u;

describe("writers of the current version", () => {
  test("each keeps the document's name or creates the entity", async () => {
    const writers = new Map<string, boolean>();
    for await (const relativePath of new Bun.Glob("**/*.ts").scan(API_SRC)) {
      if (
        relativePath.endsWith(".test.ts") ||
        relativePath.startsWith("tests/")
      ) {
        continue;
      }
      const source = await Bun.file(path.join(API_SRC, relativePath)).text();
      if (MOVES_CURRENT_VERSION_RE.test(source)) {
        writers.set(relativePath, source.includes("keepDocumentName("));
      }
    }
    const creating = [...writers]
      .filter(([, keepsName]) => !keepsName)
      .map(([relativePath]) => relativePath);
    expect(creating.toSorted()).toEqual([...FIRST_VERSION_WRITERS].toSorted());
    expect(
      [...writers]
        .filter(([, keepsName]) => keepsName)
        .map(([relativePath]) => relativePath)
        .toSorted(),
    ).toEqual([
      "handlers/entities/finalize-desktop-edit-session.ts",
      "handlers/entities/versions/delete.ts",
      "handlers/entities/versions/restore.ts",
      "lib/entity-versions/write-file-version.ts",
    ]);
  });
});
