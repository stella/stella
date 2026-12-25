import { panic } from "better-result";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { MATTER_DEADLINE_REFUSAL_CODE } from "@stll/api-contract/matter-deadlines";

import { matterDeadlines } from "@/api/db/schema";
import propose from "@/api/handlers/workspaces/deadlines/create";
import listDeadlines from "@/api/handlers/workspaces/deadlines/list";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { toSafeId } from "@/api/lib/branded-types";
import {
  type FeatureId,
  MATTER_DEADLINES_FEATURE_ID,
} from "@/api/lib/feature-access/registry";
import { computeMatterDeadline } from "@/api/lib/workspaces/deadlines/compute";
import {
  expectRefusals,
  FORBIDDEN,
  NOT_FOUND,
  rlsActors,
  shownBy,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  propose,
  "a deadline proposed from a document's passage is listed once with the working day it ends on, and a passage the document does not hold proposes nothing",
  async (verify, fixture) => {
    const { people, request, eventsAbout, ids, testDb } =
      await rlsActors(fixture);
    const features: readonly FeatureId[] = [MATTER_DEADLINES_FEATURE_ID];
    const appeal = {
      label: "Odvolání",
      jurisdiction: "CZ" as const,
      triggerDate: "2026-12-09",
      period: { amount: 15, unit: "day" as const },
    };
    const input = (
      by: keyof typeof people,
      quote = "text a1",
      granted = features,
    ) => {
      const matter = by === "stranger" ? ids.wsB1 : ids.wsA1;
      return request(propose, {
        by,
        matter,
        features: granted,
        method: "POST",
        route: "/v1/workspaces/:workspaceId/deadlines",
        body: v.parse(propose.config.body, {
          ...appeal,
          source: {
            type: "document_excerpt",
            documentId: ids.entityA1,
            quote,
          },
        }),
      });
    };
    const listed = v.object({
      deadlines: v.array(
        v.object({
          id: v.string(),
          label: v.string(),
          status: v.string(),
          computation: v.object({ computedDate: v.string() }),
          source: v.object({ quote: v.string() }),
        }),
      ),
    });
    const read = async () => ({
      ...(await shownBy(
        listDeadlines,
        listed,
        request(listDeadlines, {
          by: "owner",
          matter: ids.wsA1,
          features,
          method: "GET",
          route: "/v1/workspaces/:workspaceId/deadlines",
        }),
      )),
      events: await eventsAbout(AUDIT_RESOURCE_TYPE.WORKSPACE),
    });
    await expectRefusals(propose, read, [
      { input: input("lawyer", "text a1", []), refusal: NOT_FOUND },
      { input: input("intern"), refusal: FORBIDDEN },
      { input: input("stranger"), refusal: NOT_FOUND },
    ]);
    await verify({
      read,
      before: { deadlines: [], events: new Set() },
      refused: input("lawyer", "within thirty days"),
      refusal: {
        code: 422,
        response: {
          code: MATTER_DEADLINE_REFUSAL_CODE.quoteNotFound,
          message: "The quote is not in the document's current text.",
          hint: "Copy the passage that states the deadline word for word from read_document, then propose again.",
        },
      },
      retry: () => input("lawyer"),
      replay: "stored-response",
      seededIds: [ids.entityA1, ids.entityVersionA1, ids.wsA1],
      createdResponse: {
        idKey: "id",
        timestampFormat: "iso",
        createdAtKey: "proposedAt",
        readStoredTimestamps: async (id) => {
          const [row] = await testDb
            .select({ createdAt: matterDeadlines.proposedAt })
            .from(matterDeadlines)
            .where(eq(matterDeadlines.id, toSafeId<"matterDeadline">(id)));
          return row ?? panic("The deadline is gone");
        },
        expected: (id) => ({
          id,
          workspaceId: ids.wsA1,
          label: appeal.label,
          status: "proposed",
          computation: computeMatterDeadline(appeal).unwrap(),
          provision: null,
          source: {
            type: "document_excerpt",
            document: { type: "available", id: ids.entityA1 },
            version: { type: "available", id: ids.entityVersionA1 },
            quote: "text a1",
            span: { start: 10, end: 17 },
          },
          proposedByUserId: people.lawyer.userId,
          decidedByUserId: null,
          decidedAt: null,
          taskId: null,
        }),
      },
      created: (id) => ({
        deadlines: [
          {
            id,
            label: appeal.label,
            status: "proposed",
            // 24 December to 27 December are holidays and a Sunday.
            computation: { computedDate: "2026-12-28" },
            source: { quote: "text a1" },
          },
        ],
        events: new Set([
          {
            userId: people.lawyer.userId,
            action: AUDIT_ACTION.CREATE,
            resourceType: AUDIT_RESOURCE_TYPE.WORKSPACE,
            resourceId: ids.wsA1,
          },
        ]),
      }),
    });
  },
);
