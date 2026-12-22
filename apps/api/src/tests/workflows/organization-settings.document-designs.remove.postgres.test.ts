import { deepStrictEqual, ok } from "node:assert";

import remove from "@/api/handlers/organization-settings/document-designs/remove";
import save from "@/api/handlers/organization-settings/document-designs/save";
import upload from "@/api/handlers/organization-settings/document-designs/upload";
import {
  designWorkflow,
  emptyCatalog,
} from "@/api/tests/helpers/design-workflow";
import { withEntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  remove,
  "remove a design before its named stationery",
  async (verify, databaseUrl) => {
    await withEntityWorkflow(databaseUrl, async (fixture) => {
      const { read, letterhead, preset, deletion } = designWorkflow(fixture);
      const added = await upload.handler(await letterhead("owner"));
      ok("id" in added);
      const after = await read();
      const saved = await save.handler(preset("owner", added.id));
      ok("id" in saved);
      await verify({
        read,
        before: await read(),
        refused: deletion("letterhead", added.id),
        refusal: {
          code: 409,
          response: {
            code: "conflict",
            message: "A saved design still uses this letterhead.",
          },
        },
        retry: deletion("design", saved.id),
        success: { id: saved.id },
        after,
      });
      deepStrictEqual(await remove.handler(deletion("letterhead", added.id)), {
        id: added.id,
      });
      deepStrictEqual(await read(), emptyCatalog);
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
