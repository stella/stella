import * as v from "valibot";

import { documentReviewRuns } from "@/api/db/schema";
import saveRun from "@/api/handlers/playbooks/from-run/create";
import { createSafeId } from "@/api/lib/branded-types";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import { playbookLibrary } from "@/api/tests/helpers/playbook-library-workflow";
import {
  expectRefusals,
  FORBIDDEN,
  rlsActors,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  saveRun,
  "a finished review saved twice becomes one draft playbook with the same positions on the reviewed side, and a review still running or in another firm's matter does not",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, request, ids, testDb } = actors;
    const library = await playbookLibrary(actors);
    const position = {
      mode: "extract" as const,
      sourceId: Bun.randomUUIDv7(),
      issue: "Notice period",
      ask: {
        mode: "manual" as const,
        question: "How long is the notice period?",
        content: { version: 1 as const, type: "text" as const },
      },
      enabled: true,
    };
    const review = async (status: "completed" | "running") => {
      const id = createSafeId<"documentReviewRun">();
      const startedAt = new Date("2026-04-30T09:00:00.000Z");
      await testDb.insert(documentReviewRuns).values({
        id,
        organizationId: ids.orgA,
        workspaceId: ids.wsA1,
        entityId: ids.entityA1,
        fileFieldId: ids.fileFieldA1,
        entityVersionId: ids.entityVersionA1,
        contentSha256: (status === "completed" ? "a" : "b").repeat(64),
        basis: {
          playbook: {
            definitionId: null,
            versionId: null,
            provenance: "ephemeral",
            definitionSnapshot: {
              name: "Confirmed positions",
              positions: { version: 3, items: [position] },
              scope: null,
            },
          },
          perspective: { type: "party", role: "Vendor", name: "First Example" },
          references: [],
        },
        status,
        startedAt,
        finishedAt:
          status === "completed" ? new Date("2026-04-30T09:10:00.000Z") : null,
      });
      return id;
    };
    const finished = await review("completed");
    const running = await review("running");
    const input = (by: keyof typeof people, runId = finished) =>
      request(saveRun, {
        by,
        method: "POST",
        route: "/v1/playbooks/from-run",
        getOrgAISettings: createTestOrgAISettingsGetter(),
        body: v.parse(saveRun.config.body, {
          workspaceId: ids.wsA1,
          runId,
          name: "Sales",
        }),
      });
    await expectRefusals(saveRun, library.read, [
      { input: input("intern"), refusal: FORBIDDEN },
      {
        input: input("stranger"),
        refusal: {
          code: 404,
          response: { code: "not_found", message: "Review run not found" },
        },
      },
    ]);
    await verify({
      read: library.read,
      before: library.before,
      refused: input("lawyer", running),
      refusal: {
        code: 409,
        response: {
          message: "Only a completed review run can be saved as a playbook.",
        },
      },
      retry: () => input("lawyer"),
      replay: "stored-response",
      seededIds: library.seededIds,
      created: (id) =>
        library.added({
          id,
          name: "Sales",
          description: null,
          scope: { perspective: "seller" },
          status: "draft",
          positions: [{ issue: position.issue, sourceId: position.sourceId }],
        }),
    });
  },
);
