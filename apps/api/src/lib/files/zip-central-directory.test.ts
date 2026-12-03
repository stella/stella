import { describe, expect, test } from "bun:test";

import {
  readZipCentralDirectory,
  zipListsEntry,
} from "@/api/lib/files/zip-central-directory";

const EOCD_SIGNATURE = 0x06_05_4b_50;

type ArchiveOptions = {
  name: string;
  comment?: Uint8Array;
  /** Overrides the name length the central header declares. */
  declaredNameLength?: number;
};

/** One stored entry, its directory, and the end record with a comment. */
const archiveOf = ({
  name,
  comment = new Uint8Array(),
  declaredNameLength,
}: ArchiveOptions): Uint8Array => {
  const nameBytes = new TextEncoder().encode(name);
  const local = new Uint8Array(30 + nameBytes.length);
  const localView = new DataView(local.buffer);
  localView.setUint32(0, 0x04_03_4b_50, true);
  localView.setUint16(26, nameBytes.length, true);
  local.set(nameBytes, 30);
  const central = new Uint8Array(46 + nameBytes.length);
  const centralView = new DataView(central.buffer);
  centralView.setUint32(0, 0x02_01_4b_50, true);
  centralView.setUint16(28, declaredNameLength ?? nameBytes.length, true);
  central.set(nameBytes, 46);
  const end = new Uint8Array(22);
  const endView = new DataView(end.buffer);
  endView.setUint32(0, EOCD_SIGNATURE, true);
  endView.setUint16(8, 1, true);
  endView.setUint16(10, 1, true);
  endView.setUint32(12, central.length, true);
  endView.setUint32(16, local.length, true);
  endView.setUint16(20, comment.length, true);
  return new Uint8Array([...local, ...central, ...end, ...comment]);
};

/** A comment holding a whole end record of its own, with no comment. */
const commentWithEndRecord = (): Uint8Array => {
  const fake = new Uint8Array(30);
  const view = new DataView(fake.buffer);
  view.setUint32(4, EOCD_SIGNATURE, true);
  return fake;
};

describe("the central directory of a ZIP archive", () => {
  test("lists the entry of a commentless archive", () => {
    expect(
      zipListsEntry(
        archiveOf({ name: "word/document.xml" }),
        "word/document.xml",
      ),
    ).toBe(true);
  });

  test("finds the end record behind a comment that holds the signature", () => {
    const archive = archiveOf({
      name: "word/document.xml",
      comment: commentWithEndRecord(),
    });
    expect(
      readZipCentralDirectory(archive)?.map((entry) =>
        new TextDecoder().decode(entry.name),
      ),
    ).toEqual(["word/document.xml"]);
  });

  test("refuses an entry whose name runs past the declared directory", () => {
    const name = "content.xml";
    const archive = archiveOf({
      name,
      comment: new TextEncoder().encode("word/document.xml"),
      // Long enough to reach through the end record into the comment.
      declaredNameLength: name.length + 22 + "word/document.xml".length,
    });
    expect(readZipCentralDirectory(archive)).toBeNull();
    expect(zipListsEntry(archive, "word/document.xml")).toBe(false);
  });

  test("refuses a directory declared to run into its end record", () => {
    const archive = archiveOf({ name: "word/document.xml" });
    const view = new DataView(archive.buffer);
    const end = archive.length - 22;
    view.setUint32(end + 12, view.getUint32(end + 12, true) + 1, true);
    expect(readZipCentralDirectory(archive)).toBeNull();
  });
});
