import { deepStrictEqual, ok } from "node:assert";

import save from "@/api/handlers/organization-settings/document-designs/save";
import upload from "@/api/handlers/organization-settings/document-designs/upload";
import {
  designOptions,
  designWorkflow,
  forbiddenDesignWrite,
} from "@/api/tests/helpers/design-workflow";
import { withEntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  save,
  "members can read saved designs and concurrent default changes keep one default",
  async (verify, databaseUrl) => {
    await withEntityWorkflow(databaseUrl, async (fixture) => {
      const { read, letterhead, preset } = designWorkflow(fixture);
      const added = await upload.handler(await letterhead("owner"));
      ok("id" in added);
      const before = await read();
      await verify({
        read,
        before,
        refused: preset("member", added.id),
        refusal: forbiddenDesignWrite,
        retry: preset("owner", added.id),
        seededIds: [],
        created: (id) => ({
          ...before,
          designs: [
            {
              id,
              name: "Agreement",
              options: designOptions(added.id),
              isDefault: true,
            },
          ],
        }),
      });
      const writes = await Promise.all(
        ["Letter", "Memo"].map(
          async (name) => await save.handler(preset("owner", added.id, name)),
        ),
      );
      ok(writes.every((row) => "id" in row));
      const { designs } = await read();
      deepStrictEqual(designs.map((row) => row.name).toSorted(), [
        "Agreement",
        "Letter",
        "Memo",
      ]);
      deepStrictEqual(designs.filter((row) => row.isDefault).length, 1);
      deepStrictEqual(designs.at(0)?.isDefault, false);
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
