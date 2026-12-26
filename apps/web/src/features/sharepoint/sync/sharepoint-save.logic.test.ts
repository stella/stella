import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  SHAREPOINT_REFUSAL_CODE,
  SHAREPOINT_SYNC_AVAILABILITY,
} from "@stll/api-contract/sharepoint";
import {
  checkSharepointFileName,
  SHAREPOINT_FILE_NAME_MAX_LENGTH,
} from "@stll/api-contract/sharepoint-file-name";
import { assertProperty } from "@stll/property-testing";

import {
  SHAREPOINT_SAVE_OFFER,
  sharepointCopyName,
  sharepointNameRefusalKey,
  sharepointSaveOffer,
} from "./sharepoint-save.logic";

const COPY_SUFFIX_LENGTH = " (2)".length;
const PROPERTY_NAME_PARTS_MAX = 12;

const extensionOf = (name: string) => {
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot);
};

describe("a copy's name beside its original", () => {
  test.each([
    ["Engagement letter.docx", "Engagement letter (2).docx"],
    ["Brief.v2.pdf", "Brief.v2 (2).pdf"],
    ["Notes", "Notes (2)"],
    [".gitignore", ".gitignore (2)"],
  ])("%s becomes %s", (name, copy) => {
    expect(sharepointCopyName(name)).toBe(copy);
  });

  const name = fc
    .array(
      fc.constantFrom(
        "a",
        "Ž",
        "ع",
        " ",
        ".",
        "-",
        "_",
        "~$",
        "(2)",
        "con",
        "lpt1",
        "desktop.ini",
        ".lock",
        "_vti_",
        "docx",
      ),
      { maxLength: PROPERTY_NAME_PARTS_MAX },
    )
    .map((parts) => parts.join(""));

  test("sharepoint copy name keeps the extension and stays a name SharePoint takes", async () => {
    await assertProperty(
      "sharepoint copy name keeps the extension and stays a name SharePoint takes",
      fc.property(name, (original) => {
        const copy = sharepointCopyName(original);
        expect(copy).not.toBe(original);
        expect(extensionOf(copy)).toBe(extensionOf(original));
        if (
          checkSharepointFileName(original).type === "valid" &&
          original.length + COPY_SUFFIX_LENGTH <=
            SHAREPOINT_FILE_NAME_MAX_LENGTH
        ) {
          expect(checkSharepointFileName(copy).type).toBe("valid");
        }
      }),
    );
  });
});

describe("offering to save a document to SharePoint", () => {
  const OFFERED = {
    sync: SHAREPOINT_SYNC_AVAILABILITY.available,
    enabledCapabilities: ["files.read", "files.readwrite"],
    canUpdate: true,
    currentFileName: "Engagement letter.docx",
  } as const;

  test("a published document a member may change offers its file's name", () => {
    expect(sharepointSaveOffer(OFFERED)).toEqual({
      type: SHAREPOINT_SAVE_OFFER.offered,
      fileName: "Engagement letter.docx",
    });
  });

  test.each([
    ["before the first publish", { currentFileName: null }],
    ["to a member who may not change it", { canUpdate: false }],
    [
      "where files are not kept up to date",
      { sync: SHAREPOINT_SYNC_AVAILABILITY.unavailable },
    ],
    [
      "where the organization does not allow saving files",
      { enabledCapabilities: ["files.read"] },
    ],
  ] as const)("is hidden %s", (_case, change) => {
    expect(sharepointSaveOffer({ ...OFFERED, ...change })).toEqual({
      type: SHAREPOINT_SAVE_OFFER.hidden,
    });
  });
});

describe("a refused save", () => {
  test("a taken or refused name belongs on the name field", () => {
    expect(sharepointNameRefusalKey(SHAREPOINT_REFUSAL_CODE.nameTaken)).toBe(
      "errors.apiCodes.sharepointNameTaken",
    );
    expect(
      sharepointNameRefusalKey(SHAREPOINT_REFUSAL_CODE.invalidFileName),
    ).toBe("errors.apiCodes.sharepointInvalidFileName");
  });

  test("any other refusal is reported as a failure", () => {
    expect(
      sharepointNameRefusalKey(SHAREPOINT_REFUSAL_CODE.destinationDenied),
    ).toBeNull();
    expect(sharepointNameRefusalKey(undefined)).toBeNull();
  });
});
