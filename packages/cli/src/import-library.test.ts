import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { readCapabilityCatalog } from "./capability-catalog-data.js";
import { parseCapabilityCatalog } from "./capability-catalog-load.js";
import {
  type ImportLibraryDependencies,
  importLibraryFiles,
  type ImportLibraryInput,
  LIBRARY_IMPORT_CAPABILITIES,
  MARKDOWN_MAX_BYTES,
} from "./import-library.js";
import type { CapabilityInvocation } from "./upload-document.js";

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
        editorialCutoffDate: null,
        publisher: "Academic Press",
        isbn: null,
        language: "en",
        jurisdiction: "EU",
        primaryActEli: null,
        parts: [
          {
            fileIndex: 0,
            logicalPartId: "part-001",
            ordinal: 0,
            filename: "chapter-1.docx",
            partLabel: "Chapter 1",
            volumeLabel: null,
            sequenceNumber: 1,
            warnings: [],
          },
          {
            fileIndex: 1,
            logicalPartId: "part-002",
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

const NO_STATED_LINKS = {
  type: "stored",
  stated: 0,
  found: 0,
  notChecked: 0,
  notFound: 0,
};

const DEFAULT_BYTES = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);
const DEFAULT_SHA = "a".repeat(64);

const createDeps = ({
  invoke,
  put,
}: {
  readonly invoke: ImportLibraryDependencies["invoke"];
  readonly put?: ImportLibraryDependencies["put"];
}): ImportLibraryDependencies => ({
  invoke,
  put: put ?? (async () => Result.ok(undefined)),
  readLocalFile: async (filePath) =>
    Result.ok({
      bytes: DEFAULT_BYTES,
      mimeType:
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      name: filePath.split("/").at(-1) ?? "book.docx",
      sha256Hex: DEFAULT_SHA,
    }),
});

describe("importLibraryFiles (MCP presigned upload)", () => {
  test("dry-run preserves future metadata and projects warnings without API-only fields", async () => {
    const group = SAMPLE_PREVIEW.plan.groups.at(0);
    if (!group) {
      return panic("Expected a sample group");
    }
    const warning = {
      kind: "missing_number",
      message: "Chapter 3 missing",
    } as const;
    const dependencies = createDeps({
      invoke: async (capability) => {
        if (capability === LIBRARY_IMPORT_CAPABILITIES.reserve) {
          return {
            status: "ok",
            payload: {
              uploadId: "upload-0001",
              url: "https://storage.example.test/slot",
              headers: {},
            },
          };
        }
        if (capability !== LIBRARY_IMPORT_CAPABILITIES.inspect) {
          return panic("Unexpected commit");
        }
        return {
          status: "ok",
          payload: {
            ...SAMPLE_PREVIEW,
            plan: {
              ...SAMPLE_PREVIEW.plan,
              groups: [
                {
                  ...group,
                  titleSource: "future_source",
                  suggestedTarget: { kind: "new_work" },
                  warnings: [{ ...warning, number: 3 }],
                },
              ],
            },
          },
        };
      },
    });
    const result = await importLibraryFiles({
      dependencies,
      input: { filePaths: ["/tmp/book.docx"], dryRun: true },
    });
    if (Result.isError(result) || !result.value.dryRun) {
      return panic("Expected a preview");
    }
    const preview = result.value.preview.plan.groups.at(0);
    expect(preview).not.toHaveProperty("suggestedTarget");
    expect(preview).toHaveProperty("titleSource", "future_source");
    expect(preview?.warnings).toStrictEqual([warning]);
  });

  test("reserves uploads, PUTs bytes, inspects, commits, and assigns collections via MCP", async () => {
    const calls: { capability: string; input: Record<string, unknown> }[] = [];
    const putUrls: string[] = [];
    let uploadCounter = 0;

    const deps = createDeps({
      invoke: async (capability, input) => {
        calls.push({ capability, input });
        if (capability === LIBRARY_IMPORT_CAPABILITIES.reserve) {
          uploadCounter += 1;
          return {
            status: "ok",
            payload: {
              uploadId: `upload-000${String(uploadCounter)}`,
              url: `https://storage.example.test/slot-${String(uploadCounter)}`,
              headers: { "content-type": "application/octet-stream" },
            },
          };
        }
        if (capability === LIBRARY_IMPORT_CAPABILITIES.inspect) {
          return { status: "ok", payload: SAMPLE_PREVIEW };
        }
        if (capability === LIBRARY_IMPORT_CAPABILITIES.commit) {
          return {
            status: "ok",
            payload: {
              workId: "work-1",
              editionId: "edition-1",
              revisionId: "rev-1",
              partCount: 2,
              parseStatus: "ready",
              parseError: null,
              sectionCount: 14,
              statedLinks: NO_STATED_LINKS,
            },
          };
        }
        return { status: "ok", payload: { ok: true } };
      },
      put: async ({ url }) => {
        putUrls.push(url);
        return Result.ok(undefined);
      },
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
    if (Result.isOk(result)) {
      expect(result.value.dryRun).toBe(false);
      if (!result.value.dryRun) {
        expect(result.value.imported.workId).toBe("work-1");
        expect(result.value.imported.parseStatus).toBe("ready");
        expect(result.value.imported.collectionIds).toEqual(["col-1", "col-2"]);
        expect(result.value.imported.collectionError).toBeUndefined();
      }
    }
    expect(putUrls).toEqual([
      "https://storage.example.test/slot-1",
      "https://storage.example.test/slot-2",
    ]);
    expect(calls.map((c) => c.capability)).toEqual([
      LIBRARY_IMPORT_CAPABILITIES.reserve,
      LIBRARY_IMPORT_CAPABILITIES.reserve,
      LIBRARY_IMPORT_CAPABILITIES.inspect,
      LIBRARY_IMPORT_CAPABILITIES.commit,
      LIBRARY_IMPORT_CAPABILITIES.assignCollections,
    ]);
  });

  test("disambiguates logicalPartId when appending parts to an existing edition", async () => {
    let committedManifest: unknown;
    const deps = createDeps({
      invoke: async (capability, input) => {
        if (capability === LIBRARY_IMPORT_CAPABILITIES.reserve) {
          return {
            status: "ok",
            payload: {
              uploadId: "abcdef12-3456-7890-abcd-ef1234567890",
              url: "https://storage.example.test/slot-1",
              headers: {},
            },
          };
        }
        if (capability === LIBRARY_IMPORT_CAPABILITIES.inspect) {
          return {
            status: "ok",
            payload: {
              ...SAMPLE_PREVIEW,
              plan: {
                ...SAMPLE_PREVIEW.plan,
                groups: SAMPLE_PREVIEW.plan.groups.slice(0, 1).map((group) => ({
                  ...group,
                  parts: group.parts.slice(0, 1),
                })),
              },
            },
          };
        }
        if (capability === LIBRARY_IMPORT_CAPABILITIES.commit) {
          const body = input["body"];
          if (typeof body === "object" && body !== null && "manifest" in body) {
            committedManifest = body.manifest;
          }
          return {
            status: "ok",
            payload: {
              workId: "work-1",
              editionId: "edition-1",
              revisionId: "rev-2",
              partCount: 2,
              parseStatus: "ready",
              parseError: null,
              sectionCount: 20,
              statedLinks: NO_STATED_LINKS,
            },
          };
        }
        return { status: "ok", payload: {} };
      },
    });

    const result = await importLibraryFiles({
      dependencies: deps,
      input: {
        filePaths: ["/tmp/chapter-1.docx"],
        editionId: "edition-1",
      },
    });

    expect(Result.isOk(result)).toBe(true);
    expect(committedManifest).toMatchObject({
      mode: "append_parts",
      editionId: "edition-1",
      parts: [{ logicalPartId: "part-001-abcdef1234567890abcdef1234567890" }],
    });
  });

  test("preserves committed IDs and reports collectionError when collection assignment fails", async () => {
    const deps = createDeps({
      invoke: async (capability) => {
        if (capability === LIBRARY_IMPORT_CAPABILITIES.reserve) {
          return {
            status: "ok",
            payload: {
              uploadId: "upload-1",
              url: "https://storage.example.test/slot-1",
              headers: {},
            },
          };
        }
        if (capability === LIBRARY_IMPORT_CAPABILITIES.inspect) {
          return {
            status: "ok",
            payload: {
              ...SAMPLE_PREVIEW,
              plan: {
                ...SAMPLE_PREVIEW.plan,
                groups: SAMPLE_PREVIEW.plan.groups.slice(0, 1).map((group) => ({
                  ...group,
                  parts: group.parts.slice(0, 1),
                })),
              },
            },
          };
        }
        if (capability === LIBRARY_IMPORT_CAPABILITIES.commit) {
          return {
            status: "ok",
            payload: {
              workId: "work-9",
              editionId: "edition-9",
              revisionId: "rev-9",
              partCount: 1,
              parseStatus: "ready",
              parseError: null,
              sectionCount: 5,
              statedLinks: NO_STATED_LINKS,
            },
          };
        }
        return {
          status: "tool-error",
          result: { isError: true, content: [] },
        };
      },
    });

    const result = await importLibraryFiles({
      dependencies: deps,
      input: {
        filePaths: ["/tmp/chapter-1.docx"],
        collectionIds: ["missing-col"],
      },
    });

    expect(Result.isOk(result)).toBe(true);
    if (Result.isOk(result) && !result.value.dryRun) {
      expect(result.value.imported.workId).toBe("work-9");
      expect(result.value.imported.editionId).toBe("edition-9");
      expect(result.value.imported.revisionId).toBe("rev-9");
      expect(result.value.imported.collectionError).toBeDefined();
    }
  });

  test("rejects unsupported extensions before invoking any capability", async () => {
    let called = false;
    const deps = createDeps({
      invoke: async () => {
        called = true;
        return { status: "ok", payload: {} };
      },
    });

    const result = await importLibraryFiles({
      dependencies: deps,
      input: { filePaths: ["/tmp/notes.txt"] },
    });

    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error.type).toBe("local");
    }
    expect(called).toBe(false);
  });

  test("rejects conflicting target IDs and --collection when appending to an existing edition", async () => {
    let invokeCalls = 0;
    const deps = createDeps({
      invoke: async () => {
        invokeCalls += 1;
        return { status: "ok", payload: {} };
      },
    });
    const conflicting = await importLibraryFiles({
      dependencies: deps,
      input: {
        filePaths: ["/tmp/chapter-1.docx"],
        workId: "work-1",
        editionId: "edition-1",
      },
    });
    expect(Result.isError(conflicting)).toBe(true);
    if (Result.isError(conflicting)) {
      expect(conflicting.error).toEqual({
        type: "local",
        message:
          "--work-id cannot be combined with --edition-id / append_parts.",
      });
    }

    const collectionOnAppend = await importLibraryFiles({
      dependencies: deps,
      input: {
        filePaths: ["/tmp/chapter-1.docx"],
        editionId: "edition-1",
        collectionIds: ["col-1"],
      },
    });
    expect(Result.isError(collectionOnAppend)).toBe(true);
    if (Result.isError(collectionOnAppend)) {
      expect(collectionOnAppend.error).toEqual({
        type: "local",
        message:
          "--collection is only supported when creating a new work; manage collections on existing works with library.works.collections.update.",
      });
    }
    expect(invokeCalls).toBe(0);
  });

  test("runs capabilities the exported catalog serves as write capabilities", () => {
    const catalog = parseCapabilityCatalog(readCapabilityCatalog());
    expect(catalog).not.toBeNull();
    const byId = new Map((catalog ?? []).map((entry) => [entry.id, entry]));
    for (const capability of Object.values(LIBRARY_IMPORT_CAPABILITIES)) {
      const entry = byId.get(capability);
      expect(entry).toBeDefined();
      expect(entry?.access).toBe("write");
    }
  });

  const importMarkdownBook = async ({
    report,
    stored = NO_STATED_LINKS,
    input = {},
    refusal,
  }: {
    readonly report: Record<string, unknown>;
    readonly refusal?: Extract<CapabilityInvocation, { status: "tool-error" }>;
    readonly stored?: Record<string, unknown>;
    readonly input?: Partial<ImportLibraryInput>;
  }) => {
    const bodies = new Map<string, unknown>();
    const deps = createDeps({
      invoke: async (capability, { body }) => {
        bodies.set(capability, body);
        switch (capability) {
          case LIBRARY_IMPORT_CAPABILITIES.reserve:
            return {
              status: "ok",
              payload: {
                uploadId: "slot-1",
                url: "https://storage.example.test/slot-1",
                headers: {},
              },
            };
          case LIBRARY_IMPORT_CAPABILITIES.inspect:
            return {
              status: "ok",
              payload: {
                plan: {
                  ...SAMPLE_PREVIEW.plan,
                  groups: SAMPLE_PREVIEW.plan.groups.map((group) => ({
                    ...group,
                    editorialCutoffDate: "2090-07-01",
                    parts: group.parts.slice(0, 1),
                  })),
                },
                files: [
                  {
                    filename: "book.md",
                    frontMatterProblems: [],
                    statedLinks: report,
                  },
                ],
              },
            };
          case LIBRARY_IMPORT_CAPABILITIES.commit:
            if (refusal !== undefined) {
              return refusal;
            }
            return {
              status: "ok",
              payload: {
                workId: "work-1",
                editionId: "edition-1",
                revisionId: "rev-1",
                partCount: 1,
                parseStatus: "ready",
                parseError: null,
                sectionCount: 2,
                statedLinks: stored,
              },
            };
          case LIBRARY_IMPORT_CAPABILITIES.assignCollections:
            return panic("These imports name no collection");
          default:
            capability satisfies never;
            return panic("Unhandled capability");
        }
      },
    });
    const result = await importLibraryFiles({
      dependencies: deps,
      input: { filePaths: ["/tmp/book.md"], ...input },
    });
    return { bodies, result };
  };

  const CHECKED_REPORT = {
    type: "checked",
    stated: 2,
    found: 2,
    notChecked: 0,
    notFound: 0,
    unconfirmed: [],
    truncated: false,
  };

  test("a Markdown book keeps its day of the law and prints the links stored", async () => {
    const stored = {
      type: "stored",
      stated: 2,
      found: 1,
      notChecked: 0,
      notFound: 1,
    };
    const { bodies, result } = await importMarkdownBook({
      report: CHECKED_REPORT,
      stored,
    });
    expect(bodies.get(LIBRARY_IMPORT_CAPABILITIES.reserve)).toMatchObject({
      mimeType: "text/markdown",
    });
    expect(bodies.get(LIBRARY_IMPORT_CAPABILITIES.commit)).toMatchObject({
      manifest: { editorialCutoffDate: "2090-07-01" },
    });
    expect(result.unwrap()).toMatchObject({
      imported: { statedLinks: stored },
    });
  });

  test("links the server did not store are not reported as found", async () => {
    const { result } = await importMarkdownBook({
      report: CHECKED_REPORT,
      stored: { type: "not_stored" },
    });
    expect(result.unwrap()).toMatchObject({
      imported: { statedLinks: { type: "not_stored" } },
    });
  });

  test("the links are checked for the edition the command imports into", async () => {
    const targetOf = async (input: Partial<ImportLibraryInput>) =>
      (await importMarkdownBook({ report: CHECKED_REPORT, input })).bodies.get(
        LIBRARY_IMPORT_CAPABILITIES.inspect,
      );
    expect(await targetOf({ editionId: "edition-1" })).toMatchObject({
      target: { type: "existing_edition", editionId: "edition-1" },
    });
    expect(await targetOf({ workId: "work-1" })).toMatchObject({
      target: { type: "new_edition" },
    });
  });

  test("a refused import is a failure with the server's words, not a book", async () => {
    const refusal = {
      status: "tool-error",
      result: {
        isError: true,
        content: [{ type: "text", text: "Nothing was saved. Try again." }],
      },
    } satisfies CapabilityInvocation;
    const { result } = await importMarkdownBook({
      report: { type: "unavailable" },
      refusal,
      input: { collectionIds: ["collection-1"] },
    });
    expect(result).toMatchObject({
      status: "error",
      error: { type: "tool", result: refusal.result },
    });
  });

  test("an unreadable book is not committed", async () => {
    const { bodies, result } = await importMarkdownBook({
      report: { type: "unreadable", message: "Nested too deep" },
    });
    expect(result.isErr()).toBe(true);
    expect(bodies.has(LIBRARY_IMPORT_CAPABILITIES.commit)).toBe(false);
  });

  test("every file is checked before the first is uploaded", async () => {
    const importWith = async (
      last: Awaited<ReturnType<ImportLibraryDependencies["readLocalFile"]>>,
    ) => {
      const invoked: string[] = [];
      const deps = createDeps({
        invoke: async (capability) => {
          invoked.push(capability);
          return await Promise.resolve(panic("Nothing may be sent"));
        },
      });
      const result = await importLibraryFiles({
        dependencies: {
          ...deps,
          readLocalFile: async (filePath) =>
            filePath === "/tmp/last.md"
              ? last
              : await deps.readLocalFile(filePath),
        },
        input: { filePaths: ["/tmp/first.md", "/tmp/last.md"] },
      });
      expect(result.isErr()).toBe(true);
      return invoked;
    };
    const fileOf = (byteLength: number) =>
      Result.ok({
        bytes: new Uint8Array(byteLength),
        mimeType: "text/markdown",
        name: "last.md",
        sha256Hex: DEFAULT_SHA,
      });
    expect(await importWith(Result.err("Could not open"))).toEqual([]);
    expect(await importWith(fileOf(0))).toEqual([]);
    expect(await importWith(fileOf(MARKDOWN_MAX_BYTES + 1))).toEqual([]);
  });
});
