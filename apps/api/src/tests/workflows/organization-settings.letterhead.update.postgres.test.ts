import { deepStrictEqual, notStrictEqual, ok } from "node:assert";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import update from "@/api/handlers/organization-settings/letterhead/update";
import { withEntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import {
  donor,
  initialHeader,
  letterheadWorkflow,
  nextHeader,
  readHeaders,
} from "@/api/tests/helpers/letterhead-workflow";
import { minimalDocx } from "@/api/tests/helpers/minimal-docx";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  update,
  "an organization can replace a letterhead without exposing its source or accepting stale revisions",
  async (verify, databaseUrl) => {
    await withEntityWorkflow(databaseUrl, async (fixture) => {
      const { read, initial, status, upload, content } =
        letterheadWorkflow(fixture);
      const revision = await initial();
      const first = await donor(initialHeader);
      await verify({
        read,
        before: { headers: [], writes: 0 },
        refused: upload(
          new File(["Letterhead"], "notice.txt", { type: "text/plain" }),
          revision,
        ),
        refusal: {
          code: 400,
          response: {
            code: "document_format_unsupported",
            message: "Upload a DOCX file for the organization letterhead.",
          },
        },
        retry: upload(first, revision),
        success: { configured: true },
        after: { headers: [initialHeader], writes: 1 },
      });
      const current = await status();
      ok(current.configured);
      notStrictEqual(current.revision, revision);
      await withEntityWorkflow(databaseUrl, async (other) => {
        const neighbor = letterheadWorkflow(other);
        const empty = await neighbor.initial();
        deepStrictEqual(await neighbor.content(empty), { docxBase64: null });
        const crossOrganization = await neighbor.content(current.revision);
        ok("code" in crossOrganization && crossOrganization.code === 409);
        deepStrictEqual(await neighbor.read(), { headers: [], writes: 0 });
      });
      const projection = await content(current.revision);
      ok("docxBase64" in projection && projection.docxBase64);
      deepStrictEqual(
        await readHeaders(Uint8Array.fromBase64(projection.docxBase64)),
        [initialHeader],
      );

      const noHeader = new File(
        [new Uint8Array(await minimalDocx("<w:p/>"))],
        "body.docx",
        { type: DOCX_MIME_TYPE },
      );
      const invalid = await update.handler(upload(noHeader, current.revision));
      ok("code" in invalid && invalid.code === 422);
      deepStrictEqual(await status(), current);
      deepStrictEqual(await read(), { headers: [initialHeader], writes: 1 });

      const replacement = await donor(nextHeader);
      deepStrictEqual(
        await update.handler(upload(replacement, current.revision)),
        { configured: true },
      );
      const stale = await update.handler(upload(first, current.revision));
      ok("code" in stale && stale.code === 409);
      const outdated = await content(current.revision);
      ok("code" in outdated && outdated.code === 409);
      deepStrictEqual(await read(), { headers: [nextHeader], writes: 2 });
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
