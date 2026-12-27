import { eq } from "drizzle-orm";
import * as v from "valibot";

import {
  SCOUT_KEY,
  SIGNAL_KIND,
  SIGNAL_KIND_ORIGIN,
  SIGNAL_SEVERITY,
  SIGNAL_STATUS,
  SIGNAL_VIEW,
} from "@stll/api-contract/signals";
import type { SignalView } from "@stll/api-contract/signals";

import { signalEvents, signals } from "@/api/db/schema";
import listSignals from "@/api/handlers/signals/list";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { rlsActors } from "@/api/tests/helpers/rls-actors";
import { shownBy } from "@/api/tests/helpers/rls-actors";

type Actors = Awaited<ReturnType<typeof rlsActors>>;

/** The moment the inbox tests act at. */
export const INBOX_NOW = new Date("2026-03-02T09:00:00Z");
const RAISED_AT = new Date("2026-03-01T09:00:00Z");

const listedSignals = v.object({
  items: v.array(
    v.object({
      id: v.string(),
      status: v.string(),
      snoozedUntil: v.nullable(v.string()),
      assigneeUserId: v.nullable(v.string()),
      dismissReason: v.nullable(v.string()),
      resolvedAt: v.nullable(v.string()),
    }),
  ),
});

/** One matter's inbox: two raised signals, as each of its views lists them. */
export const inboxSignals = async ({
  people,
  request,
  eventsAbout,
  ids,
  testDb,
}: Actors) => {
  const raise = async (title: string) => {
    const kind = SIGNAL_KIND.REQUEST_SUBMITTED;
    const shown = {
      id: createSafeId<"signal">(),
      workspaceId: ids.wsA1,
      kind,
      origin: SIGNAL_KIND_ORIGIN[kind],
      scoutKey: SCOUT_KEY.MANUAL_REQUEST,
      severity: SIGNAL_SEVERITY.NOTICE,
      title,
      summary: title,
      subject: {
        type: "entity" as const,
        workspaceId: ids.wsA1,
        entityId: ids.entityA1,
      },
      evidence: { kind, description: title, attachments: [] },
      suggestions: [],
    };
    await testDb.insert(signals).values({
      ...shown,
      organizationId: ids.orgA,
      dedupeKey: `inbox:${shown.id}`,
      createdAt: RAISED_AT,
      updatedAt: RAISED_AT,
    });
    return shown;
  };
  const signal = await raise("Doplnit plnou moc");
  const beside = await raise("Ověřit doručení");

  const listed = async (view: SignalView) => {
    const { items } = await shownBy(
      listSignals,
      listedSignals,
      request(listSignals, {
        by: "owner",
        method: "GET",
        route: "/v1/signals",
        query: { view, matterId: ids.wsA1 },
      }),
    );
    return new Set(items);
  };
  const untouched = {
    status: SIGNAL_STATUS.NEW,
    snoozedUntil: null,
    assigneeUserId: null,
    dismissReason: null,
    resolvedAt: null,
  };
  const read = async () => ({
    open: await listed(SIGNAL_VIEW.OPEN),
    snoozed: await listed(SIGNAL_VIEW.SNOOZED),
    resolved: await listed(SIGNAL_VIEW.RESOLVED),
    history: await testDb
      .select({
        type: signalEvents.type,
        actorUserId: signalEvents.actorUserId,
        payload: signalEvents.payload,
      })
      .from(signalEvents)
      .where(eq(signalEvents.organizationId, ids.orgA)),
    events: await eventsAbout(AUDIT_RESOURCE_TYPE.SIGNAL),
  });
  return {
    signal,
    /** The signals as the inbox lists them before anybody acts. */
    raised: { ...untouched, id: signal.id },
    beside: { ...untouched, id: beside.id },
    read,
    before: {
      open: new Set([
        { ...untouched, id: signal.id },
        { ...untouched, id: beside.id },
      ]),
      snoozed: new Set(),
      resolved: new Set(),
      history: [],
      events: new Set(),
    },
    /** The answer to a lawyer who moved the signal to `state`. */
    answer: (
      state: Partial<Record<keyof typeof untouched, string | null>>,
    ) => ({
      ...signal,
      workspaceName: "WS A1",
      workspaceColor: null,
      confidence: null,
      assigneeUserName: null,
      assigneeUserImage: null,
      createdByUserId: null,
      acceptedResult: null,
      ...untouched,
      ...state,
      createdAt: RAISED_AT.toISOString(),
      updatedAt: INBOX_NOW.toISOString(),
    }),
    events: new Set([
      {
        userId: people.lawyer.userId,
        action: AUDIT_ACTION.UPDATE,
        resourceType: AUDIT_RESOURCE_TYPE.SIGNAL,
        resourceId: signal.id,
      },
    ]),
  };
};

export const SIGNAL_MISSING = {
  code: 404,
  response: { code: "not_found", message: "Signal not found" },
} as const;

export const SIGNAL_RESOLVED = {
  code: 409,
  response: {
    code: "signal_already_decided",
    message: "Signal is no longer in a state that allows this action",
  },
} as const;
