import { panic } from "better-result";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { savedTimeNarratives } from "@/api/db/schema";
import saveNarrative from "@/api/handlers/saved-time-narratives/create";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { toSafeId } from "@/api/lib/branded-types";
import {
  billingActors,
  expectRefusals,
  NOT_FOUND,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";
import { savedNarratives } from "@/api/tests/helpers/saved-narrative-workflow";

testRlsWriteWorkflow(
  saveNarrative,
  "a saved narrative joins the intern's own list once and stays off a colleague's, and a blank one is refused",
  async (verify, fixture) => {
    const actors = await billingActors(fixture);
    const { people, request, testDb } = actors;
    const { own, colleague, read } = await savedNarratives(actors);
    const saved = {
      name: "Drafting",
      narrative: "Drafting the reply to the claim",
      narrativeLanguage: "en",
    };
    const input = (
      narrative: string,
      granted: { features?: readonly [] } = {},
    ) =>
      request(saveNarrative, {
        by: "intern",
        ...granted,
        method: "POST",
        route: "/v1/saved-time-narratives",
        body: v.parse(saveNarrative.config.body, { ...saved, narrative }),
      });
    await expectRefusals(saveNarrative, read, [
      {
        input: input(saved.narrative, { features: [] }),
        refusal: NOT_FOUND,
      },
    ]);
    await verify({
      read,
      before: { own: [own], colleague: [colleague], events: new Set() },
      refused: input("   "),
      refusal: {
        code: 400,
        response: { message: "Name and narrative must contain text" },
      },
      retry: () => input(saved.narrative),
      replay: "stored-response",
      seededIds: [own.id, colleague.id],
      createdResponse: {
        idKey: "id",
        expected: (id) => ({ id, ...saved }),
        timestampFormat: "iso",
        readStoredTimestamps: async (id) => {
          const [row] = await testDb
            .select({
              createdAt: savedTimeNarratives.createdAt,
              updatedAt: savedTimeNarratives.updatedAt,
            })
            .from(savedTimeNarratives)
            .where(
              eq(savedTimeNarratives.id, toSafeId<"savedTimeNarrative">(id)),
            );
          return row ?? panic("The narrative is not stored");
        },
      },
      created: (id) => ({
        own: [own, { id, ...saved }],
        colleague: [colleague],
        events: new Set([
          {
            userId: people.intern.userId,
            action: AUDIT_ACTION.CREATE,
            resourceType: AUDIT_RESOURCE_TYPE.SAVED_TIME_NARRATIVE,
            resourceId: id,
          },
        ]),
      }),
    });
  },
);
