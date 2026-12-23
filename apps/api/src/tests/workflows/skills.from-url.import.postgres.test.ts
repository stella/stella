import { deepStrictEqual, ok } from "node:assert";
import * as v from "valibot";

import importFromUrl from "@/api/handlers/skills/from-url/import";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  installedNotice,
  NOTICE_SKILL_SOURCE,
  serveSkillSources,
  withSkillLibraryWorkflow,
} from "@/api/tests/helpers/skill-library-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  importFromUrl,
  "a skill imported from a link is one skill however often the link is imported",
  async (verify, databaseUrl) => {
    await withSkillLibraryWorkflow(
      databaseUrl,
      async ({ context, read, before, seededIds, withSkill }) => {
        const url = "https://skills.example.test/notice/SKILL.md";
        const input = (scope: "private" | "team") =>
          createTestHandlerContext<Parameters<typeof importFromUrl.handler>[0]>(
            {
              ...context,
              body: v.parse(importFromUrl.config.body, { scope, url }),
            },
          );
        const sources = serveSkillSources({ [url]: NOTICE_SKILL_SOURCE });
        try {
          await verify({
            read,
            before,
            refused: input("team"),
            refusal: {
              code: 403,
              response: {
                message: "Only admins and owners can install team skills",
              },
            },
            retry: input("private"),
            seededIds,
            createdResponse: {
              idKey: "id",
              expected: (id) => ({ id, skippedFiles: [] }),
            },
            created: (id) => withSkill(id, installedNotice("url")),
          });
          const saved = await read();
          const imported = [...saved.skills].find(
            ({ origin }) => origin === "url",
          );
          ok(imported);
          deepStrictEqual(await importFromUrl.handler(input("private")), {
            id: imported.id,
            skippedFiles: [],
          });
          deepStrictEqual(await read(), saved);
        } finally {
          sources.mockRestore();
        }
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
