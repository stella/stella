import { describe, expect, test } from "bun:test";

import {
  DESKTOP_EDIT_FILE_TYPE_CONFIG,
  DESKTOP_EDIT_FILE_TYPES,
  type DesktopEditFileType,
} from "@stll/api-contract";
import { ZipArchive } from "@stll/docx-core/zip";

import { validateDesktopEditFileBuffer } from "./validate-desktop-edit-file-buffer";

const CONTENT_TYPES_NAMESPACE =
  "http://schemas.openxmlformats.org/package/2006/content-types";

type MakePackageOptions = {
  fileType: DesktopEditFileType;
  mainPartContentType?: string;
  mainRootNamespace?: string;
};

const makePackage = async ({
  fileType,
  mainPartContentType,
  mainRootNamespace,
}: MakePackageOptions) => {
  const config = DESKTOP_EDIT_FILE_TYPE_CONFIG[fileType];
  const zip = new ZipArchive();
  zip.set(
    "[Content_Types].xml",
    `<?xml version="1.0"?><Types xmlns="${CONTENT_TYPES_NAMESPACE}"><Override PartName="/${config.mainPartPath}" ContentType="${mainPartContentType ?? config.mainPartContentType}"/></Types>`,
  );
  zip.set(
    config.mainPartPath,
    `<?xml version="1.0"?><x:${config.mainRootLocalName} xmlns:x="${mainRootNamespace ?? config.mainRootNamespaces[0]}"/>`,
  );
  return (await zip.generate({ compression: "store" })).buffer;
};

describe("desktop edit file validation", () => {
  for (const fileType of DESKTOP_EDIT_FILE_TYPES) {
    test(`accepts every standard ${fileType} namespace`, async () => {
      const config = DESKTOP_EDIT_FILE_TYPE_CONFIG[fileType];

      await Promise.all(
        config.mainRootNamespaces.map(async (mainRootNamespace) => {
          const buffer = await makePackage({ fileType, mainRootNamespace });

          expect(
            await validateDesktopEditFileBuffer({ buffer, fileType }),
          ).toEqual({
            valid: true,
          });
        }),
      );
    });

    test(`rejects a ${fileType} package with the wrong main namespace`, async () => {
      const buffer = await makePackage({
        fileType,
        mainRootNamespace: "urn:wrong-office-namespace",
      });

      expect(await validateDesktopEditFileBuffer({ buffer, fileType })).toEqual(
        {
          valid: false,
          error: `Malformed ${DESKTOP_EDIT_FILE_TYPE_CONFIG[fileType].mainPartPath}: unexpected root element`,
        },
      );
    });

    test(`rejects a ${fileType} package with the wrong main-part content type`, async () => {
      const config = DESKTOP_EDIT_FILE_TYPE_CONFIG[fileType];
      const buffer = await makePackage({
        fileType,
        mainPartContentType: "application/xml",
      });

      expect(await validateDesktopEditFileBuffer({ buffer, fileType })).toEqual(
        {
          valid: false,
          error: `Malformed [Content_Types].xml: missing /${config.mainPartPath} override`,
        },
      );
    });
  }

  test("rejects a valid package from a different Office family", async () => {
    const buffer = await makePackage({ fileType: "xlsx" });

    expect(
      await validateDesktopEditFileBuffer({ buffer, fileType: "pptx" }),
    ).toEqual({
      valid: false,
      error: "Missing ppt/presentation.xml",
    });
  });

  test("rejects a package without content type declarations", async () => {
    const zip = new ZipArchive();
    zip.set(
      "word/document.xml",
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>',
    );
    const buffer = (await zip.generate({ compression: "store" })).buffer;

    expect(
      await validateDesktopEditFileBuffer({ buffer, fileType: "docx" }),
    ).toEqual({
      valid: false,
      error: "Missing [Content_Types].xml",
    });
  });

  test("rejects a malformed main part", async () => {
    const config = DESKTOP_EDIT_FILE_TYPE_CONFIG.xlsx;
    const zip = new ZipArchive();
    zip.set(
      "[Content_Types].xml",
      `<?xml version="1.0"?><Types xmlns="${CONTENT_TYPES_NAMESPACE}"><Override PartName="/${config.mainPartPath}" ContentType="${config.mainPartContentType}"/></Types>`,
    );
    zip.set(
      config.mainPartPath,
      `<x:workbook xmlns:x="${config.mainRootNamespaces[0]}">`,
    );
    const buffer = (await zip.generate({ compression: "store" })).buffer;

    const result = await validateDesktopEditFileBuffer({
      buffer,
      fileType: "xlsx",
    });

    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.error).toContain("Malformed xl/workbook.xml");
    }
  });
});
