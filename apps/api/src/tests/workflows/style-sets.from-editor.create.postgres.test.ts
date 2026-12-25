import { setSystemTime } from "bun:test";
import * as v from "valibot";

import create from "@/api/handlers/style-sets/from-editor/create";
import { createStellaStyleEditorPreset } from "@/api/lib/style-set-editor";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { LIBRARY_FORBIDDEN } from "@/api/tests/helpers/library-rls-actor";
import { withPostgresActor } from "@/api/tests/helpers/postgres-actor-workflow";
import { withStyleSetCreation } from "@/api/tests/helpers/style-set-creation-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  create,
  "a style built in the editor sent twice becomes one style set with its stored package",
  async (verify, databaseUrl) => {
    const savedAt = new Date("2026-01-02T10:00:00Z");
    const { settings } = createStellaStyleEditorPreset();
    await withPostgresActor(databaseUrl, async (fixture) => {
      setSystemTime(savedAt);
      try {
        await withStyleSetCreation(
          fixture,
          async ({ context, creates }) => {
            const input = (role: "intern" | "owner") =>
              createTestHandlerContext<Parameters<typeof create.handler>[0]>({
                ...context({
                  role,
                  method: "PUT",
                  route: "/v1/style-sets/editor",
                }),
                body: v.parse(create.config.body, { name: "House", settings }),
              });
            await verify({
              ...creates("House"),
              refused: input("intern"),
              refusal: LIBRARY_FORBIDDEN,
              retry: () => input("owner"),
              replay: "stored-response",
            });
          },
          savedAt,
        );
      } finally {
        setSystemTime();
      }
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
