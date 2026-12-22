import { panic } from "better-result";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import {
  LOOKUP_FORMAT_PREFERENCE,
  templateLookupFormats,
} from "@/api/db/schema";
import create from "@/api/handlers/templates/lookup-formats/create";
import { toSafeId } from "@/api/lib/branded-types";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  LIBRARY_FORBIDDEN,
  libraryActor,
} from "@/api/tests/helpers/library-rls-actor";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  create,
  "a repeated format save keeps one shared format and chooses no default",
  async (verify, fixture) => {
    const { testDb } = fixture;
    const { context, organizationId } = libraryActor(fixture);
    const saved = {
      registry: "ares" as const,
      name: "Short",
      format: "{name}",
    };
    const input = (role: "intern" | "owner") =>
      createTestHandlerContext<Parameters<typeof create.handler>[0]>({
        ...context({
          role,
          method: "POST",
          route: "/v1/templates/lookup-formats",
        }),
        body: v.parse(create.config.body, saved),
      });
    await verify({
      read: async () =>
        await testDb
          .select({
            id: templateLookupFormats.id,
            registry: templateLookupFormats.registry,
            name: templateLookupFormats.name,
            format: templateLookupFormats.format,
            preference: templateLookupFormats.preference,
          })
          .from(templateLookupFormats)
          .where(eq(templateLookupFormats.organizationId, organizationId)),
      before: [],
      refused: input("intern"),
      refusal: LIBRARY_FORBIDDEN,
      retry: () => input("owner"),
      replay: "stored-response",
      created: (id) => [
        { id, ...saved, preference: LOOKUP_FORMAT_PREFERENCE.SAVED },
      ],
      createdResponse: {
        idKey: "id",
        expected: (id) => ({ id, ...saved }),
        timestampFormat: "iso",
        readStoredTimestamps: async (id) => {
          const [row] = await testDb
            .select({ createdAt: templateLookupFormats.createdAt })
            .from(templateLookupFormats)
            .where(
              eq(
                templateLookupFormats.id,
                toSafeId<"templateLookupFormat">(id),
              ),
            );
          return row ?? panic("Missing created format");
        },
      },
      seededIds: [],
    });
  },
);
