import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import {
  type ImportLibraryDependencies,
  importLibraryFiles,
  type InspectLibraryResponse,
} from "./import-library.js";

const SAMPLE_PREVIEW: InspectLibraryResponse = {
  derived: {
    title: "Civil Code Commentary",
    authors: ["J. Novak"],
    workKind: "commentary",
    editionLabel: "2nd edition, 2025",
    publicationYear: 2025,
    publisher: "Academic Press",
    isbn: null,
    language: "en",
    jurisdiction: "EU",
    primaryActEli: null,
  },
  parts: [
    {
      fileIndex: 0,
      fileName: "chapter-1.docx",
      logicalPartId: "part-1",
      partLabel: "Chapter 1",
      volumeLabel: null,
    },
    {
      fileIndex: 1,
      fileName: "chapter-2.docx",
      logicalPartId: "part-2",
      partLabel: "Chapter 2",
      volumeLabel: null,
    },
  ],
};

const DEFAULT_FILES: Readonly<Record<string, Uint8Array>> = {
  "/tmp/chapter-1.docx": new Uint8Array([0x50, 0x4b, 0x03, 0x04]),
  "/tmp/chapter-2.docx": new Uint8Array([0x50, 0x4b, 0x03, 0x04]),
};

const createDeps = (
  fetchImpl: ImportLibraryDependencies["fetchFn"],
  files: Readonly<Record<string, Uint8Array>> = DEFAULT_FILES,
): ImportLibraryDependencies => ({
  serverUrl: "https://api.example.test/",
  token: "test-token",
  readLocalFile: async (filePath) => {
    const found = files[filePath];
    if (!found) {
      return await Promise.reject(new TypeError(`ENOENT: ${filePath}`));
    }
    return found;
  },
  fetchFn: fetchImpl,
});

describe("importLibraryFiles", () => {
  test("inspects and commits multi-part files with collection assignment", async () => {
    const calls: {
      url: string;
      method: string;
      manifest?: unknown;
      body?: unknown;
    }[] = [];
    const deps = createDeps(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.endsWith("/v1/library/imports/inspect")) {
        calls.push({ url, method });
        return Response.json(SAMPLE_PREVIEW);
      }
      if (url.endsWith("/v1/library/imports/commit")) {
        const form = init?.body instanceof FormData ? init.body : undefined;
        const manifestRaw = form?.get("manifestJson");
        calls.push({
          url,
          method,
          manifest:
            typeof manifestRaw === "string" ? JSON.parse(manifestRaw) : null,
        });
        return Response.json({
          workId: "work-1",
          editionId: "edition-1",
          revisionId: "rev-1",
          sectionCount: 12,
          partCount: 2,
          mode: "new_work",
          title: "Custom Title",
        });
      }
      if (url.endsWith("/v1/library/works/work-1/collections")) {
        calls.push({
          url,
          method,
          body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
        });
        return Response.json({ ok: true });
      }
      return new Response("Not found", { status: 404 });
    });

    const result = await importLibraryFiles({
      dependencies: deps,
      input: {
        filePaths: ["/tmp/chapter-1.docx", "/tmp/chapter-2.docx"],
        title: "Custom Title",
        collectionIds: ["col-1", "col-2"],
      },
    });

    expect(Result.isOk(result)).toBe(true);
    if (Result.isOk(result) && !result.value.dryRun) {
      expect(result.value.imported.workId).toBe("work-1");
      expect(result.value.imported.collectionIds).toEqual(["col-1", "col-2"]);
    }
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "POST https://api.example.test/v1/library/imports/inspect",
      "POST https://api.example.test/v1/library/imports/commit",
      "PUT https://api.example.test/v1/library/works/work-1/collections",
    ]);
    expect(calls[1]?.manifest).toMatchObject({
      mode: "new_work",
      title: "Custom Title",
      workKind: "commentary",
      publicationYear: 2025,
    });
    expect(calls[2]?.body).toEqual({ collectionIds: ["col-1", "col-2"] });
  });

  test("stops after inspect when dryRun is true", async () => {
    const urls: string[] = [];
    const deps = createDeps(async (input) => {
      urls.push(String(input));
      return Response.json(SAMPLE_PREVIEW);
    });

    const result = await importLibraryFiles({
      dependencies: deps,
      input: {
        filePaths: ["/tmp/chapter-1.docx"],
        dryRun: true,
      },
    });

    expect(Result.isOk(result)).toBe(true);
    if (Result.isOk(result)) {
      expect(result.value.dryRun).toBe(true);
    }
    expect(urls).toEqual([
      "https://api.example.test/v1/library/imports/inspect",
    ]);
  });

  test("rejects unsupported file extensions before making network requests", async () => {
    let called = false;
    const deps = createDeps(async () => {
      called = true;
      return Response.json({});
    });

    const result = await importLibraryFiles({
      dependencies: deps,
      input: { filePaths: ["/tmp/notes.txt"] },
    });

    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error.type).toBe("validation");
    }
    expect(called).toBe(false);
  });
});
