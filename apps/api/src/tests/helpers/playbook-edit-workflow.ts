import { setSystemTime } from "bun:test";
import { eq } from "drizzle-orm";
import { deepStrictEqual } from "node:assert";

import {
  playbookDefinitions,
  playbookDefinitionVersions,
} from "@/api/db/schema";
import { unwrapStatus } from "@/api/http/status";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { VERSION_CONFLICT_ERROR_CODE } from "@/api/lib/optimistic-concurrency";
import {
  PLAYBOOK_VERSION_SOURCE,
  type PlaybookPositions,
} from "@/api/lib/workflow/playbook-positions";
import {
  type DefinitionFixture,
  withOverlappingWrites,
} from "@/api/tests/helpers/definition-workflow";

const conflict = {
  code: VERSION_CONFLICT_ERROR_CODE,
  message: "Playbook changed while it was being edited; reload and try again",
};

const prepare = async ({
  db,
  organizationId,
  actorUserId,
  context,
  events,
}: DefinitionFixture) => {
  const id = createSafeId<"playbookDefinition">();
  const start = new Date("2026-03-16T08:30:00Z");
  const next = new Date(start.getTime() + 1);
  const sourceId = createSafeId<"property">();
  const positions = (question: string) =>
    ({
      version: 3,
      items: [
        {
          mode: "extract",
          sourceId,
          issue: "Notice period",
          enabled: true,
          ask: {
            question,
            content: { version: 1, type: "text" },
          },
        },
      ],
    }) as const satisfies PlaybookPositions;
  const published = {
    name: "Lease review",
    positions: positions("What is the notice period?"),
  };
  const target = {
    ...published,
    status: "approved",
    approvedAt: start,
    approvedBy: actorUserId,
    updatedAt: start,
    updatedBy: null,
  } as const;
  await db
    .insert(playbookDefinitions)
    .values({ ...target, id, organizationId });
  const snapshot = {
    ...published,
    version: 1,
    source: PLAYBOOK_VERSION_SOURCE.APPROVAL,
    createdBy: actorUserId,
  };
  await db.insert(playbookDefinitionVersions).values({
    ...snapshot,
    organizationId,
    playbookDefinitionId: id,
    id: createSafeId<"playbookDefinitionVersion">(),
  });
  const read = async () => {
    const audits = await events();
    return {
      definitions: await db
        .select({
          name: playbookDefinitions.name,
          positions: playbookDefinitions.positions,
          status: playbookDefinitions.status,
          approvedAt: playbookDefinitions.approvedAt,
          approvedBy: playbookDefinitions.approvedBy,
          updatedAt: playbookDefinitions.updatedAt,
          updatedBy: playbookDefinitions.updatedBy,
        })
        .from(playbookDefinitions)
        .where(eq(playbookDefinitions.organizationId, organizationId)),
      versions: await db
        .select({
          name: playbookDefinitionVersions.name,
          positions: playbookDefinitionVersions.positions,
          version: playbookDefinitionVersions.version,
          source: playbookDefinitionVersions.source,
          createdBy: playbookDefinitionVersions.createdBy,
        })
        .from(playbookDefinitionVersions)
        .where(eq(playbookDefinitionVersions.organizationId, organizationId))
        .orderBy(playbookDefinitionVersions.version),
      audits,
    };
  };
  const expectedUpdatedAt = start.toISOString();
  const saved = { ...target, updatedBy: actorUserId, updatedAt: next };
  const audits = [
    {
      userId: actorUserId,
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.PLAYBOOK,
      resourceId: id,
    },
  ];
  const edit = {
    name: "Commercial lease review",
    positions: positions(
      "What notice must the landlord give before termination?",
    ),
    expectedUpdatedAt,
  };
  const input = (method: "PUT" | "POST", compete?: () => Promise<unknown>) => ({
    ...context(
      "owner",
      compete,
      new Request(
        `https://example.test/v1/playbooks/${id}${method === "POST" ? "/approve" : ""}`,
        { method },
      ),
    ),
    params: { playbookId: id },
  });
  return {
    input,
    read,
    edit,
    before: { definitions: [target], versions: [snapshot], audits: [] },
    edited: {
      definitions: [
        {
          ...saved,
          name: edit.name,
          positions: edit.positions,
          status: "draft",
          approvedAt: null,
          approvedBy: null,
        },
      ],
      versions: [snapshot],
      audits,
    },
    approved: {
      definitions: [saved],
      versions: [snapshot, { ...snapshot, version: 2 }],
      audits,
    },
    stale: new Date(0).toISOString(),
    refusal: { code: 409, response: conflict },
    updatedAt: next.toISOString(),
    expectedUpdatedAt,
  };
};

export const withPlaybookEdit = async (
  databaseUrl: string,
  run: (fixture: Awaited<ReturnType<typeof prepare>>) => Promise<void>,
) =>
  await withOverlappingWrites(databaseUrl, async (fixture) => {
    const scenario = await prepare(fixture);
    setSystemTime(new Date(scenario.expectedUpdatedAt));
    try {
      await run(scenario);
      const [competing] = await Promise.all(fixture.pending);
      deepStrictEqual(unwrapStatus(competing), { code: 409, value: conflict });
    } finally {
      setSystemTime();
    }
  });
