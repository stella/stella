import { Result } from "better-result";
import { deepStrictEqual, ok } from "node:assert";

import save from "@/api/handlers/organization-settings/document-designs/save";
import upload from "@/api/handlers/organization-settings/document-designs/upload";
import { prepareAuthoredDocument } from "@/api/lib/docx-authoring/organization-letterhead";
import {
  designWorkflow,
  emptyCatalog,
  forbiddenDesignWrite,
} from "@/api/tests/helpers/design-workflow";
import { withEntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import {
  initialHeader,
  readHeaders,
} from "@/api/tests/helpers/letterhead-workflow";
import { minimalDocx } from "@/api/tests/helpers/minimal-docx";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  upload,
  "only admins can add named stationery and only the active organization can use it",
  async (verify, databaseUrl) => {
    await withEntityWorkflow(databaseUrl, async (fixture) => {
      const { read, letterhead } = designWorkflow(fixture);
      await verify({
        read,
        before: emptyCatalog,
        refused: await letterhead("member"),
        refusal: forbiddenDesignWrite,
        retry: await letterhead("owner"),
        seededIds: [],
        created: (id) => ({
          ...emptyCatalog,
          letterheads: [{ id, name: "Correspondence" }],
        }),
      });
      const selected = (await read()).letterheads.at(0);
      ok(selected);
      const options = {
        kind: "generated",
        stationery: { type: "named", id: selected.id },
        document: await minimalDocx("<w:p/><w:sectPr/>"),
      } as const;
      const result = await prepareAuthoredDocument({
        ...options,
        scopedDb: fixture.scopedDb,
        organizationId: fixture.organizationId,
      });
      ok(Result.isOk(result));
      deepStrictEqual(await readHeaders(new Uint8Array(result.value)), [
        initialHeader,
      ]);
      await withEntityWorkflow(databaseUrl, async (other) => {
        const neighbor = designWorkflow(other);
        deepStrictEqual(await neighbor.read(), emptyCatalog);
        const cross = await prepareAuthoredDocument({
          ...options,
          scopedDb: other.scopedDb,
          organizationId: other.organizationId,
        });
        ok(Result.isError(cross) && cross.error.status === 422);
        const refused = await save.handler(
          neighbor.preset("owner", selected.id),
        );
        ok("code" in refused && refused.code === 422);
        deepStrictEqual(await neighbor.read(), emptyCatalog);
      });
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
