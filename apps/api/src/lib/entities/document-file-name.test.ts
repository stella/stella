import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import path from "node:path";

import { assertProperty } from "@stll/property-testing";

import {
  documentFileName,
  documentNameForFile,
} from "@/api/lib/entities/document-file-name";

const API_SRC = path.resolve(import.meta.dir, "../..");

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
});

describe("documentNameForFile", () => {
  test.each([
    ["Lease.docx", ".docx", ".docx", "Lease.docx"],
    ["Lease.DOCX", ".docx", ".docx", "Lease.DOCX"],
    ["Lease.docx", ".docx", ".pdf", "Lease.pdf"],
    ["Site plan.dwg", ".dwg", ".pdf", "Site plan.pdf"],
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

  test("a second version of the same format changes nothing more", () => {
    const extension = fc.constantFrom(".docx", ".pdf", ".txt", ".dwg", "");
    assertProperty(
      "document-name-settles-in-one-step",
      fc.property(
        fc.string({ minLength: 1, maxLength: 40 }),
        extension,
        extension,
        extension,
        (stem, named, previousExtension, next) => {
          const once = documentNameForFile({
            name: `${stem}${named}`,
            previousExtension,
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
