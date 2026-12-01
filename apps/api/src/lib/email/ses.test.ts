import { describe, expect, test } from "bun:test";

import { toSesInlineAttachment } from "./ses";

/** A PNG signature: the 0x89 lead byte and CRLF are what a 7bit part breaks. */
const PNG_SIGNATURE = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

describe("toSesInlineAttachment", () => {
  test("sends binary image bytes base64-encoded, untouched", () => {
    const attachment = toSesInlineAttachment({
      contentId: "sign-in-location-map",
      filename: "sign-in-location.png",
      contentType: "image/png",
      content: PNG_SIGNATURE,
    });

    expect(attachment).toEqual({
      RawContent: PNG_SIGNATURE,
      FileName: "sign-in-location.png",
      ContentType: "image/png",
      ContentId: "sign-in-location-map",
      ContentDisposition: "INLINE",
      ContentTransferEncoding: "BASE64",
    });
  });
});
