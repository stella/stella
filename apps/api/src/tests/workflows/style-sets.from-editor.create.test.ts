import { setSystemTime } from "bun:test";
import * as v from "valibot";

import create from "@/api/handlers/style-sets/from-editor/create";
import { createStellaStyleEditorPreset } from "@/api/lib/style-set-editor";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { LIBRARY_FORBIDDEN } from "@/api/tests/helpers/library-rls-actor";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";
import { withStyleSetCreation } from "@/api/tests/helpers/style-set-creation-workflow";

testRlsWriteWorkflow(
  create,
  "a style built in the editor becomes one style set with its stored package",
  async (verify, fixture) => {
    const savedAt = new Date("2026-01-02T10:00:00Z");
    const { settings } = createStellaStyleEditorPreset();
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
            retry: input("owner"),
          });
        },
        savedAt,
      );
    } finally {
      setSystemTime();
    }
  },
);
