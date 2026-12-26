import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { chatLocalRunFilePart } from "@stll/api-contract/chat-run-target";
import { USER_FILE_URL_PREFIX } from "@stll/api-contract/user-file-url";
import { assertProperty } from "@stll/property-testing";

import {
  attachmentLook,
  previewFit,
  sentAttachmentControls,
} from "./attachment-preview";
import { shownFileOf } from "./chat-messages";

// A ThumbHash blur as the server renders it: a PNG data URL.
const PLACEHOLDER =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jB1sAAAAASUVORK5CYII=";

/** A sent file's part as the server stores it, read as the thread reads it. */
const storedFile = ({
  fileId,
  filename,
  mimeType,
  placeholder,
}: {
  fileId: string;
  filename: string;
  mimeType: string;
  placeholder?: string;
}) =>
  shownFileOf(
    chatLocalRunFilePart({
      url: `${USER_FILE_URL_PREFIX}${fileId}`,
      filename,
      mimeType,
      ...(placeholder === undefined ? {} : { placeholder }),
    }),
  ) ?? expect.unreachable("a stored file part is a file");

describe("how a sent file shows", () => {
  test("a file with a thumbnail shows it as a card, a page naming its type", () => {
    expect(
      attachmentLook({
        failed: false,
        file: storedFile({
          fileId: "file-lease",
          filename: "Nájemní smlouva.pdf",
          mimeType: "application/pdf",
          placeholder: PLACEHOLDER,
        }),
      }),
    ).toEqual({
      type: "card",
      fileId: "file-lease",
      placeholder: PLACEHOLDER,
      badge: "PDF",
    });
    // An image shows what it is.
    expect(
      attachmentLook({
        failed: false,
        file: storedFile({
          fileId: "file-stamp",
          filename: "Razítko.png",
          mimeType: "image/png",
          placeholder: PLACEHOLDER,
        }),
      }),
    ).toEqual({
      type: "card",
      fileId: "file-stamp",
      placeholder: PLACEHOLDER,
      badge: null,
    });
  });

  test("the server's placeholder decides, not the file's type", () => {
    // A PDF or an image stored before thumbnails were made has none.
    for (const mimeType of ["application/pdf", "image/jpeg"]) {
      expect(
        attachmentLook({
          failed: false,
          file: storedFile({ fileId: "f1", filename: "Spis", mimeType }),
        }),
      ).toEqual({ type: "chip" });
    }
    // Any type the server one day makes a thumbnail of shows it.
    expect(
      attachmentLook({
        failed: false,
        file: storedFile({
          fileId: "file-brief",
          filename: "Žaloba.docx",
          mimeType:
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          placeholder: PLACEHOLDER,
        }),
      }),
    ).toMatchObject({ type: "card", badge: "DOCX" });
  });

  test("a thumbnail that did not load leaves the chip", () => {
    expect(
      attachmentLook({
        failed: true,
        file: storedFile({
          fileId: "file-lease",
          filename: "Lease.pdf",
          mimeType: "application/pdf",
          placeholder: PLACEHOLDER,
        }),
      }),
    ).toEqual({ type: "chip" });
  });

  test("draws no placeholder but the server's PNG blur, and no file it cannot name", () => {
    for (const placeholder of [
      "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
      "https://storage.example.com/blur.png",
      `${PLACEHOLDER}") , url("https://storage.example.com/x.png`,
      "data:image/png;base64,",
    ]) {
      expect(
        attachmentLook({
          failed: false,
          file: storedFile({
            fileId: "f1",
            filename: "Stamp.png",
            mimeType: "image/png",
            placeholder,
          }),
        }),
      ).toEqual({ type: "chip" });
    }
    // A file carried inline, not stored by the server, has no thumbnail there.
    expect(
      attachmentLook({
        failed: false,
        file:
          shownFileOf({
            type: "image",
            source: {
              type: "data",
              value: "iVBORw0KGgo=",
              mimeType: "image/png",
            },
            metadata: { filename: "Stamp.png", placeholder: PLACEHOLDER },
          }) ?? expect.unreachable("an inline image part is a file"),
      }),
    ).toEqual({ type: "chip" });
  });
});

describe("how a loaded thumbnail fills its card", () => {
  const FRAME = { width: 144, height: 112 };

  test("a portrait page shows its top, a landscape image fills from its centre", () => {
    expect(
      previewFit({ frame: FRAME, image: { width: 595, height: 842 } }),
    ).toEqual({ type: "top", aspectRatio: 595 / 842 });
    expect(
      previewFit({ frame: FRAME, image: { width: 1600, height: 900 } }),
    ).toEqual({ type: "cover" });
    // An image that reports no size still fills the card.
    expect(
      previewFit({ frame: FRAME, image: { width: 0, height: 0 } }),
    ).toEqual({ type: "cover" });
  });

  test("a page shown from its top covers the whole card", async () => {
    const side = fc.integer({ min: 1, max: 4096 });
    await assertProperty(
      "a page shown from its top covers the whole card",
      fc.property(side, side, side, side, (fw, fh, iw, ih) => {
        const fit = previewFit({
          frame: { width: fw, height: fh },
          image: { width: iw, height: ih },
        });
        if (fit.type === "top") {
          // At the card's width the page stands at least as tall as the card,
          // so only its bottom is cut off.
          expect(fw / fit.aspectRatio).toBeGreaterThanOrEqual(fh);
        }
      }),
    );
  });
});

describe("how a sent file answers a touch", () => {
  const STORED_ID = "0193a8f2-7c1d-7e4b-9a2f-3c5d6e7f8a9b";
  const controls = ({
    fileId,
    onMessageLongPress,
    opened = [],
    opening,
  }: {
    fileId: string | null;
    onMessageLongPress?: () => void;
    opened?: string[];
    opening: string | null;
  }) =>
    sentAttachmentControls({
      canOpen: true,
      fileId,
      onMessageLongPress,
      open: (id) => {
        opened.push(id);
      },
      opening,
      status: "idle",
    });

  test("a file with no id is idle while nothing is being opened", () => {
    expect(controls({ fileId: null, opening: null }).status).toBe("idle");
    expect(controls({ fileId: STORED_ID, opening: null }).status).toBe("idle");
  });

  test("a long press is the message's, a tap still opens the file", () => {
    const opened: string[] = [];
    const onMessageLongPress = () => {};
    const stored = controls({
      fileId: STORED_ID,
      onMessageLongPress,
      opened,
      opening: null,
    });

    expect(stored.onLongPress).toBe(onMessageLongPress);
    stored.onPress?.();
    expect(opened).toEqual([STORED_ID]);
  });

  test("only the file being opened is busy", () => {
    expect(controls({ fileId: STORED_ID, opening: STORED_ID }).status).toBe(
      "busy",
    );
    expect(controls({ fileId: null, opening: STORED_ID }).status).toBe("idle");
  });
});
