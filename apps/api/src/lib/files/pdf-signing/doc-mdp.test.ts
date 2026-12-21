import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import {
  blankPagePdf,
  openSigningEditor,
} from "@/api/lib/files/darkline-page-editor";
import { signedPdfFixture } from "@/api/tests/helpers/signed-pdf";

const read = async (source: Uint8Array) => {
  using pdf = await openSigningEditor(source);
  return pdf.certification();
};

describe("reading a certification's modification permission", () => {
  test("reports no certification on an ordinary PDF", async () => {
    expect(await read(await blankPagePdf(300, 400))).toBeUndefined();
  });

  test("reports no certification on a signed but uncertified PDF", async () => {
    expect(await read(await signedPdfFixture("scan"))).toBeUndefined();
  });

  test.each([1, 2, 3] as const)(
    "reads P=%d off the catalog's certification",
    async (permission) => {
      expect(await read(await signedPdfFixture(`certify-${permission}`))).toBe(
        permission,
      );
    },
  );

  test("treats an absent or out-of-range P as the default of 2", async () => {
    for (const permission of [null, 0, 7] as const) {
      expect(
        await read(await signedPdfFixture(`certify-${permission ?? "null"}`)),
      ).toBe(2);
    }
  });

  test("still finds a certification after a later revision drops its catalog entry", async () => {
    const stripped = await signedPdfFixture("drop-perms");
    const revision = Buffer.from(stripped)
      .toString("latin1")
      .split("%%EOF")
      .at(-2);
    expect(revision).toContain("/Catalog");
    expect(revision).not.toContain("/Perms");
    expect(await read(stripped)).toBe(1);
  });

  test("reports an unreadable input separately from an unsigned PDF", async () => {
    const result = await Result.tryPromise(
      async () => await read(new TextEncoder().encode("not a pdf")),
    );
    expect(result.isErr()).toBe(true);
  });
});
