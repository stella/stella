import { describe, expect, test } from "bun:test";

import {
  desktopEditMimeTypeForFileType,
  EDIT_SESSION_FILE_TYPE_CONFIG,
  EDIT_SESSION_FILE_TYPES,
  sessionFileTypeForMimeType,
} from "./desktop-edit-file-types";

describe("desktop edit file types", () => {
  test("round-trips every supported file type through its canonical MIME", () => {
    for (const fileType of EDIT_SESSION_FILE_TYPES) {
      const mimeType = desktopEditMimeTypeForFileType(fileType);

      expect(sessionFileTypeForMimeType(mimeType)).toBe(fileType);
      expect(EDIT_SESSION_FILE_TYPE_CONFIG[fileType].extension).toBe(
        `.${fileType}`,
      );
    }
  });

  test("rejects unsupported MIME types", () => {
    expect(sessionFileTypeForMimeType("image/png")).toBeNull();
  });
});
