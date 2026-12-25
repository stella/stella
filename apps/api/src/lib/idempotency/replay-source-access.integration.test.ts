import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import {
  documentReviewReferencePassages,
  documentReviewRuns,
  playbookDefinitions,
  savedSearches,
  workspaceMembers,
} from "@/api/db/schema";
import createPlaybook from "@/api/handlers/playbooks/create";
import createPlaybookFromRun from "@/api/handlers/playbooks/from-run/create";
import createSavedSearch from "@/api/handlers/saved-searches/create";
import { HttpStatusResponse } from "@/api/http/status";
import { createSafeId } from "@/api/lib/branded-types";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import { rlsActors } from "@/api/tests/helpers/rls-actors";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

/** A lawyer who also works on the organization's second matter, until `leave`. */
const secondMatter = async () => {
  const actors = await rlsActors(await getRlsFixture());
  const { ids, people, request, testDb } = actors;
  const { userId } = people.lawyer;
  const reachable = [ids.wsA1, ids.wsA2];
  await testDb
    .insert(workspaceMembers)
    .values(reachable.map((workspaceId) => ({ workspaceId, userId })))
    .onConflictDoNothing();
  const leave = async () => {
    reachable.pop();
    await testDb
      .delete(workspaceMembers)
      .where(
        and(
          eq(workspaceMembers.workspaceId, ids.wsA2),
          eq(workspaceMembers.userId, userId),
        ),
      );
  };
  const getActiveWorkspaceIds = async () =>
    await Promise.resolve([...reachable]);
  return { getActiveWorkspaceIds, ids, leave, request, testDb };
};

type Repeated<Input extends { request: Request }> = {
  subject: { handler: (input: Input) => unknown };
  input: () => Input;
  leave: () => Promise<void>;
  stored: () => Promise<number>;
  refusal: { code: number; message: string };
};

/** One key gives one answer while the second matter is open, and none after. */
const expectAnswerFollowsAccess = async <Input extends { request: Request }>({
  subject,
  input,
  leave,
  stored,
  refusal,
}: Repeated<Input>) => {
  const key = Bun.randomUUIDv7();
  const send = async (submission: string) => {
    const sent = input();
    sent.request.headers.set("Idempotency-Key", submission);
    return await subject.handler(sent);
  };
  const before = await stored();
  const created = await send(key);
  expect(created).toHaveProperty("id");
  const repeated = await send(key);
  if (!(repeated instanceof Response)) {
    panic("The repeated request must answer from its receipt");
  }
  expect(await repeated.json()).toHaveProperty(
    "id",
    v.parse(v.object({ id: v.string() }), created).id,
  );
  expect(await stored()).toBe(before + 1);

  await leave();
  for (const submission of [key, Bun.randomUUIDv7()]) {
    const refused = await send(submission);
    if (!(refused instanceof HttpStatusResponse)) {
      panic("A request without the matter must be refused");
    }
    expect(refused.code).toBe(refusal.code);
    expect(refused.response).toMatchObject({ message: refusal.message });
    expect(refused.response).not.toHaveProperty("id");
  }
  expect(await stored()).toBe(before + 1);
};

// timeout: the first suite initializes the shared PGlite schema
beforeAll(async () => {
  await getRlsFixture();
}, 120_000);
afterAll(releaseRlsFixture);

test("a saved search repeats its answer while its matters are open to the person", async () => {
  const { getActiveWorkspaceIds, ids, leave, request, testDb } =
    await secondMatter();
  await expectAnswerFollowsAccess({
    subject: createSavedSearch,
    input: () =>
      request(createSavedSearch, {
        by: "lawyer",
        method: "POST",
        route: "/v1/saved-searches",
        getActiveWorkspaceIds,
        body: v.parse(createSavedSearch.config.body, {
          name: "Notices",
          criteria: {
            version: 1,
            query: "termination notice",
            types: ["document"],
            kinds: [],
            mimeTypes: [],
            editedByUserIds: [],
            sort: "relevance",
            workspaceIds: [ids.wsA2],
          },
        }),
      }),
    leave,
    stored: async () =>
      await testDb.$count(
        savedSearches,
        eq(savedSearches.organizationId, ids.orgA),
      ),
    refusal: {
      code: 422,
      message: "Saved search includes an inaccessible or inactive workspace",
    },
  });
});

test("a new playbook repeats its answer while its source documents are open to the author", async () => {
  const { getActiveWorkspaceIds, ids, leave, request, testDb } =
    await secondMatter();
  const position = {
    mode: "extract",
    sourceId: Bun.randomUUIDv7(),
    issue: "Governing law",
    ask: { question: "", content: { version: 1, type: "text" } },
    sources: [{ workspaceId: ids.wsA2, entityId: ids.entityA2 }],
    enabled: true,
  };
  await expectAnswerFollowsAccess({
    subject: createPlaybook,
    input: () =>
      request(createPlaybook, {
        by: "lawyer",
        method: "POST",
        route: "/v1/playbooks",
        getActiveWorkspaceIds,
        getOrgAISettings: createTestOrgAISettingsGetter(),
        body: v.parse(createPlaybook.config.body, {
          name: "Leases",
          positions: { version: 3, items: [position] },
        }),
      }),
    leave,
    stored: async () =>
      await testDb.$count(
        playbookDefinitions,
        eq(playbookDefinitions.organizationId, ids.orgA),
      ),
    refusal: {
      code: 403,
      message: "A position cites a source document you cannot read.",
    },
  });
});

test("a playbook from a review repeats its answer while the review's references are open to the person", async () => {
  const { getActiveWorkspaceIds, ids, leave, request, testDb } =
    await secondMatter();
  const passage = {
    id: createSafeId<"documentReviewReferencePassage">(),
    workspaceId: ids.wsA2,
    entityId: ids.entityA2,
    fileFieldId: createSafeId<"field">(),
    entityVersionId: ids.entityVersionA2,
    blockId: "para-9",
  };
  await testDb.insert(documentReviewReferencePassages).values({
    ...passage,
    organizationId: ids.orgA,
    text: "Claims must be notified within six months.",
  });
  const runId = createSafeId<"documentReviewRun">();
  await testDb.insert(documentReviewRuns).values({
    id: runId,
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    entityId: ids.entityA1,
    fileFieldId: createSafeId<"field">(),
    entityVersionId: ids.entityVersionA1,
    contentSha256: "d".repeat(64),
    status: "completed",
    startedAt: new Date("2026-04-30T09:00:00.000Z"),
    finishedAt: new Date("2026-04-30T09:10:00.000Z"),
    basis: {
      perspective: { type: "neutral" },
      references: [],
      playbook: {
        definitionId: null,
        versionId: null,
        provenance: "ephemeral",
        definitionSnapshot: {
          name: "Review positions",
          scope: null,
          positions: {
            version: 3,
            items: [
              {
                mode: "graded",
                sourceId: Bun.randomUUIDv7(),
                issue: "Claims period",
                severity: "high",
                standard: {
                  source: "reference",
                  termKind: "parameter",
                  passages: [passage],
                },
                ask: { mode: "auto" },
                enabled: true,
              },
            ],
          },
        },
      },
    },
  });
  await expectAnswerFollowsAccess({
    subject: createPlaybookFromRun,
    input: () =>
      request(createPlaybookFromRun, {
        by: "lawyer",
        method: "POST",
        route: "/v1/playbooks/from-run",
        getActiveWorkspaceIds,
        getOrgAISettings: createTestOrgAISettingsGetter(),
        body: { workspaceId: ids.wsA1, runId },
      }),
    leave,
    stored: async () =>
      await testDb.$count(
        playbookDefinitions,
        eq(playbookDefinitions.organizationId, ids.orgA),
      ),
    refusal: {
      code: 403,
      message:
        "Saving this review as a playbook needs access to every reference document it used.",
    },
  });
});
