import { panic } from "better-result";
import { setSystemTime } from "bun:test";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import {
  SCOUT_KEY,
  SIGNAL_KIND,
  SIGNAL_KIND_ORIGIN,
  SIGNAL_SEVERITY,
  SIGNAL_STATUS,
  SUGGESTION_KIND,
} from "@stll/api-contract/signals";

import { entities, signals } from "@/api/db/schema";
import acceptSignal from "@/api/handlers/signals/acceptances/create";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { SEARCH_PROJECTION_KIND } from "@/api/lib/search/projection-repair-queue";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withLostCommitEffects } from "@/api/tests/helpers/lost-commit-effects";
import { matterActor } from "@/api/tests/helpers/rls-matter-actor";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  acceptSignal,
  "an accepted task suggestion resolves its signal and stores one task, and a suggestion not offered does neither",
  async (verify, fixture) => {
    const { testDb, ids } = fixture;
    const { context, trailOf, organizationId, userId, workspaceId } =
      matterActor(fixture);
    const signalId = createSafeId<"signal">();
    const taskName = "Doplnit plnou moc k podání";
    const kind = SIGNAL_KIND.REQUEST_SUBMITTED;
    const shown = {
      id: signalId,
      workspaceId,
      kind,
      origin: SIGNAL_KIND_ORIGIN[kind],
      scoutKey: SCOUT_KEY.MANUAL_REQUEST,
      severity: SIGNAL_SEVERITY.NOTICE,
      title: taskName,
      summary: taskName,
      subject: {
        type: "entity" as const,
        workspaceId,
        entityId: ids.entityA1,
      },
      evidence: { kind, description: taskName, attachments: [] },
      suggestions: [
        {
          kind: SUGGESTION_KIND.CREATE_TASK,
          workspaceId,
          name: taskName,
          dueAt: null,
        },
      ],
    };
    await testDb.insert(signals).values({
      ...shown,
      organizationId,
      dedupeKey: `accept:${signalId}`,
    });
    const input = (
      suggestionKind: (typeof SUGGESTION_KIND)["ASSIGN" | "CREATE_TASK"],
    ) =>
      createTestHandlerContext<Parameters<typeof acceptSignal.handler>[0]>({
        ...context({
          method: "POST",
          route: "/v1/signals/:signalId/acceptances",
        }),
        params: { signalId },
        body: v.parse(acceptSignal.config.body, { suggestionKind }),
      });
    const acceptedWith = (entityId: string) => ({
      suggestionKind: SUGGESTION_KIND.CREATE_TASK,
      result: { type: "entity", entityId, workspaceId },
    });
    const now = new Date("2026-03-02T09:00:00Z");
    setSystemTime(now);
    try {
      await withLostCommitEffects(async () => {
        await verify({
          read: async () => {
            const tasks = await testDb
              .select({ id: entities.id, createdBy: entities.createdBy })
              .from(entities)
              .where(
                and(
                  eq(entities.workspaceId, workspaceId),
                  eq(entities.name, taskName),
                ),
              );
            const [signal] = await testDb
              .select({
                status: signals.status,
                acceptedResult: signals.acceptedResult,
              })
              .from(signals)
              .where(eq(signals.id, signalId));
            const trail = await trailOf(tasks.map(({ id }) => id));
            return {
              signal,
              tasks,
              marks: trail.marks,
              // A deployment with governed work also audits the obligation.
              events: trail.events.filter(
                ({ resourceType }) =>
                  resourceType === AUDIT_RESOURCE_TYPE.ENTITY,
              ),
            };
          },
          before: {
            signal: { status: SIGNAL_STATUS.NEW, acceptedResult: null },
            tasks: [],
            events: [],
            marks: [],
          },
          refused: input(SUGGESTION_KIND.ASSIGN),
          refusal: {
            code: 400,
            response: { message: "Suggestion is not offered by this signal" },
          },
          retry: () => input(SUGGESTION_KIND.CREATE_TASK),
          replay: "stored-response",
          seededIds: [signalId, ids.entityA1],
          createdResponse: {
            idIn: ["acceptedResult", "result"],
            idKey: "entityId",
            expected: (entityId) => ({
              ...shown,
              workspaceName: "WS A1",
              workspaceColor: null,
              confidence: null,
              status: SIGNAL_STATUS.ACCEPTED,
              snoozedUntil: null,
              assigneeUserId: null,
              assigneeUserName: null,
              assigneeUserImage: null,
              createdByUserId: null,
              dismissReason: null,
              acceptedResult: acceptedWith(entityId),
              resolvedAt: now.toISOString(),
            }),
            timestampFormat: "iso",
            readStoredTimestamps: async () => {
              const [row] = await testDb
                .select({
                  createdAt: signals.createdAt,
                  updatedAt: signals.updatedAt,
                })
                .from(signals)
                .where(eq(signals.id, signalId));
              return row ?? panic("The signal is gone");
            },
          },
          created: (id) => ({
            signal: {
              status: SIGNAL_STATUS.ACCEPTED,
              acceptedResult: acceptedWith(id),
            },
            tasks: [{ id, createdBy: userId }],
            events: [
              {
                action: AUDIT_ACTION.CREATE,
                resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
                resourceId: id,
              },
            ],
            marks: [{ kind: SEARCH_PROJECTION_KIND.entity, sourceId: id }],
          }),
        });
      });
    } finally {
      setSystemTime();
    }
  },
);
