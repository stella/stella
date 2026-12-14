import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import {
  type ImportLibraryDependencies,
  importLibraryFiles,
} from "./import-library.js";

const SAMPLE_PREVIEW = {
  plan: {
    recommendedMode: "one_book",
    totalFiles: 2,
    groups: [
      {
        groupId: "group-1",
        suggestedTitle: "Civil Code Commentary",
        titleSource: "docx_properties",
        authors: ["J. Novak"],
        editionLabel: "2nd edition, 2025",
        publicationYear: 2025,
        publisher: "Academic Press",
        isbn: null,
        language: "en",
        jurisdiction: "EU",
        primaryActEli: null,
        suggestedTarget: { kind: "new_work" },
        parts: [
          {
            fileIndex: 0,
            logicalPartId: "part-1",
            ordinal: 0,
            filename: "chapter-1.docx",
            partLabel: "Chapter 1",
            volumeLabel: null,
            sequenceNumber: 1,
            warnings: [],
          },
          {
            fileIndex: 1,
            logicalPartId: "part-2",
            ordinal: 1,
            filename: "chapter-2.docx",
            partLabel: "Chapter 2",
            volumeLabel: null,
            sequenceNumber: 2,
            warnings: [],
          },
        ],
        warnings: [],
      },
    ],
  },
  files: [],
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
          partCount: 2,
          parseStatus: "ready",
          parseError: null,
          sectionCount: 12,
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
        workKind: "commentary",
        collectionIds: ["col-1", "col-2"],
      },
    });

    expect(Result.isOk(result)).toBe(true);
    if (Result.isOk(result) && !result.value.dryRun) {
      expect(result.value.imported.workId).toBe("work-1");
      expect(result.value.imported.parseStatus).toBe("ready");
      expect(result.value.imported.parseError).toBeNull();
      expect(result.value.imported.title).toBe("Custom Title");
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

  test("preserves parseStatus and parseError when server assembly fails", async () => {
    const urls: string[] = [];
    const deps = createDeps(async (input) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith("/v1/library/imports/inspect")) {
        return Response.json(SAMPLE_PREVIEW);
      }
      if (url.endsWith("/v1/library/imports/commit")) {
        return Response.json({
          workId: "work-2",
          editionId: "edition-2",
          revisionId: "rev-2",
          partCount: 1,
          parseStatus: "failed",
          parseError: "Corrupt DOCX XML",
          sectionCount: 0,
        });
      }
      return new Response("Not found", { status: 404 });
    });

    const result = await importLibraryFiles({
      dependencies: deps,
      input: {
        filePaths: ["/tmp/chapter-1.docx"],
        collectionIds: ["col-1"],
      },
    });

    expect(Result.isOk(result)).toBe(true);
    if (Result.isOk(result) && !result.value.dryRun) {
      expect(result.value.imported.workId).toBe("work-2");
      expect(result.value.imported.parseStatus).toBe("failed");
      expect(result.value.imported.parseError).toBe("Corrupt DOCX XML");
      expect(result.value.imported.collectionIds).toBeUndefined();
    }
    expect(urls).toEqual([
      "https://api.example.test/v1/library/imports/inspect",
      "https://api.example.test/v1/library/imports/commit",
    ]);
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
