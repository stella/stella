import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";

import { LIBRARY_MARKDOWN_MAX_BYTES } from "@stll/api-contract/library-markdown";
import {
  DOCX_MIME_TYPE,
  MARKDOWN_MIME_TYPE,
} from "@stll/api-contract/mime-types";

import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import inspectLibraryImport from "@/api/handlers/library/imports/previews/create";
import { createSafeId } from "@/api/lib/branded-types";
import {
  createTestHandlerContext,
  NO_AUDIT,
} from "@/api/tests/helpers/handler-context";
import { minimalDocx } from "@/api/tests/helpers/minimal-docx";
import {
  executeRowsSafeDb,
  executeRowsScopedDb,
} from "@/api/tests/helpers/pglite-rows-scoped-db";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

let testDb: TestDatabase;
let ids: TestIds;

beforeAll(async () => {
  ({ testDb, ids } = await getRlsFixture());
});

afterAll(async () => {
  await releaseRlsFixture();
});

type InspectContext = Parameters<typeof inspectLibraryImport.handler>[0];

const inspect = async (body: InspectContext["body"]) =>
  await inspectLibraryImport.handler(
    createTestHandlerContext<InspectContext>({
      audit: NO_AUDIT,
      safeDb: executeRowsSafeDb(
        createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
      ),
      scopedDb: executeRowsScopedDb(
        createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
      ),
      session: { activeOrganizationId: ids.orgA },
      user: { id: ids.userA1 },
      body,
    }),
  );

test("a preview proposes the edition the book prints on its title page", async () => {
  const body = [
    "Vzorový komentář",
    "3. vydání",
    "© Vzorové nakladatelství 2031",
  ]
    .map((line) => `<w:p><w:r><w:t>${line}</w:t></w:r></w:p>`)
    .join("");
  const file = new File(
    [new Uint8Array(await minimalDocx(body))],
    "scan.docx",
    { type: DOCX_MIME_TYPE },
  );
  const inspected = await inspect({ files: file });
  if (!("plan" in inspected)) {
    panic("The import was not inspected");
  }
  expect(
    inspected.plan.groups.map(({ editionLabel, publicationYear }) => ({
      editionLabel,
      publicationYear,
    })),
  ).toEqual([{ editionLabel: "3. vydání", publicationYear: 2031 }]);
});

test("a preview for an edition of nobody is refused", async () => {
  const file = new File(["# Kniha\n\nText."], "book.md", {
    type: MARKDOWN_MIME_TYPE,
  });
  expect(
    await inspect({
      files: file,
      targetJson: {
        type: "existing_edition",
        editionId: createSafeId<"libraryEdition">(),
      },
    }),
  ).toMatchObject({ code: 404 });
});

test("a Markdown book over the size limit is refused before it is read", async () => {
  const bookOf = (bytes: number) =>
    new File([new Uint8Array(bytes).fill(0x61)], "book.md", {
      type: MARKDOWN_MIME_TYPE,
    });
  expect(
    await inspect({ files: bookOf(LIBRARY_MARKDOWN_MAX_BYTES + 1) }),
  ).toMatchObject({
    code: 400,
    response: { hint: expect.stringContaining("Split the book") },
  });
});
