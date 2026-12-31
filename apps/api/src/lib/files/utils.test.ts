import { describe, expect, test } from "bun:test";

import { toSafeId } from "@/api/lib/branded-types";

import { resolveUploadMime } from "./upload-mime";
import { createFileKey, createUserFileKey, getFileExtension } from "./utils";

describe("resolveUploadMime", () => {
  test("recovers .msg reported as octet-stream", () => {
    expect(
      resolveUploadMime({
        declaredMime: "application/octet-stream",
        statedName: "Re Contract.msg",
      }),
    ).toBe("application/vnd.ms-outlook");
  });

  test("recovers .eml reported with an empty type", () => {
    expect(
      resolveUploadMime({ declaredMime: "", statedName: "thread.EML" }),
    ).toBe("message/rfc822");
  });

  test("recovers markdown reported as octet-stream", () => {
    expect(
      resolveUploadMime({
        declaredMime: "application/octet-stream",
        statedName: "notes.MD",
      }),
    ).toBe("text/markdown");
  });

  test("strips parameters from inferred text MIME types", () => {
    for (const [fileName, mimeType] of [
      ["notes.txt", "text/plain"],
      ["page.html", "text/html"],
      ["data.json", "application/json"],
    ] as const) {
      expect(
        resolveUploadMime({
          declaredMime: "application/octet-stream",
          statedName: fileName,
        }),
      ).toBe(mimeType);
    }
  });

  test("canonicalizes supported MIME aliases", () => {
    expect(
      resolveUploadMime({
        declaredMime: "application/x-pdf",
        statedName: "contract.pdf",
      }),
    ).toBe("application/pdf");
    expect(
      resolveUploadMime({
        declaredMime: "image/jpg",
        statedName: "photo.jpg",
      }),
    ).toBe("image/jpeg");
  });

  test("recovers previewable documents reported as generic", () => {
    expect(
      resolveUploadMime({
        declaredMime: "application/octet-stream",
        statedName: "CONTRACT.PDF",
      }),
    ).toBe("application/pdf");
    expect(
      resolveUploadMime({
        declaredMime: "application/octet-stream",
        statedName: "contract.docx",
      }),
    ).toBe(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
  });

  test("recovers converted document formats, extensions no type table lists included", () => {
    for (const [fileName, mimeType] of [
      ["smlouva.wpd", "application/vnd.wordperfect"],
      ["SMLOUVA.WP5", "application/vnd.wordperfect"],
      ["dopis.wps", "application/vnd.ms-works"],
      ["nabidka.pages", "application/vnd.apple.pages"],
      ["rozpocet.numbers", "application/vnd.apple.numbers"],
      ["vestnik.mht", "multipart/related"],
      ["vestnik.MHTML", "multipart/related"],
    ] as const) {
      expect(
        resolveUploadMime({ declaredMime: "", statedName: fileName }),
      ).toBe(mimeType);
    }
  });

  test("recovers Pages and Numbers declared as plain ZIP archives, and only those", () => {
    for (const [declaredMime, fileName, mimeType] of [
      ["application/zip", "nabidka.pages", "application/vnd.apple.pages"],
      [
        "application/x-zip-compressed",
        "rozpocet.numbers",
        "application/vnd.apple.numbers",
      ],
      ["application/zip", "kniha.epub", "application/epub+zip"],
      ["application/zip", "smlouva.wpd", "application/zip"],
      ["application/zip", "archiv.zip", "application/zip"],
      ["application/pdf", "nabidka.pages", "application/pdf"],
    ] as const) {
      expect(resolveUploadMime({ declaredMime, statedName: fileName })).toBe(
        mimeType,
      );
    }
  });

  test("recovers previewable images without a mirrored extension map", () => {
    for (const [fileName, mimeType] of [
      ["photo.PNG", "image/png"],
      ["photo.JPG", "image/jpeg"],
      ["photo.GIF", "image/gif"],
      ["photo.WEBP", "image/webp"],
    ] as const) {
      expect(
        resolveUploadMime({
          declaredMime: "application/octet-stream",
          statedName: fileName,
        }),
      ).toBe(mimeType);
    }
  });

  test("leaves a well-typed MIME unchanged", () => {
    expect(
      resolveUploadMime({
        declaredMime: "application/pdf",
        statedName: "weird-name.msg",
      }),
    ).toBe("application/pdf");
  });

  test("leaves a generic type unchanged for unknown extensions", () => {
    expect(
      resolveUploadMime({
        declaredMime: "application/octet-stream",
        statedName: "archive.bin",
      }),
    ).toBe("application/octet-stream");
  });

  test("leaves a generic type unchanged when there is no extension", () => {
    expect(
      resolveUploadMime({
        declaredMime: "application/octet-stream",
        statedName: "msg",
      }),
    ).toBe("application/octet-stream");
  });

  test("bounds untrusted filenames before MIME lookup", () => {
    expect(
      resolveUploadMime({
        declaredMime: "application/octet-stream",
        statedName: `${"a".repeat(10_000)}.PDF`,
      }),
    ).toBe("application/pdf");
    expect(
      resolveUploadMime({
        declaredMime: "application/octet-stream",
        statedName: `file.${"a".repeat(10_000)}`,
      }),
    ).toBe("application/octet-stream");
  });

  test("rejects unsafe extension characters before MIME lookup", () => {
    expect(
      resolveUploadMime({
        declaredMime: "application/octet-stream",
        statedName: "evidence.\0pdf",
      }),
    ).toBe("application/octet-stream");
  });
});

describe("getFileExtension", () => {
  test("keeps text/markdown on the legacy fallback storage extension", () => {
    expect(getFileExtension("text/markdown")).toBe("bin");
  });
});

describe("S3 object-key tenant scoping", () => {
  test("createFileKey is prefixed by organization then workspace", () => {
    const key: string = createFileKey({
      organizationId: toSafeId<"organization">("org_1"),
      workspaceId: toSafeId<"workspace">("ws_1"),
      fileId: "file_1",
      mimeType: "text/markdown",
    });
    expect(key).toBe("org_1/ws_1/file_1.bin");
    // The tenant prefix is the durable isolation boundary; it must lead.
    expect(key.startsWith("org_1/ws_1/")).toBe(true);
  });

  test("createUserFileKey is prefixed by the owning organization", () => {
    const key: string = createUserFileKey({
      organizationId: toSafeId<"organization">("org_1"),
      fileId: "file_1",
      mimeType: "text/markdown",
    });
    expect(key).toBe("org_1/file_1.bin");
    expect(key.startsWith("org_1/")).toBe(true);
  });

  test("keys contain no path-traversal segments for branded ids", () => {
    const key = createFileKey({
      organizationId: toSafeId<"organization">("org_1"),
      workspaceId: toSafeId<"workspace">("ws_1"),
      fileId: "file_1",
      mimeType: "application/pdf",
    });
    expect(key).not.toContain("..");
    expect(key.split("/")).toHaveLength(3);
  });
});
