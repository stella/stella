import * as v from "valibot";

import listColumns from "@/api/handlers/properties/list";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { rlsActors } from "@/api/tests/helpers/rls-actors";
import { shownBy } from "@/api/tests/helpers/rls-actors";

type Actors = Awaited<ReturnType<typeof rlsActors>>;

const shownColumns = v.array(
  v.object({
    id: v.string(),
    name: v.string(),
    status: v.string(),
    content: v.object({ type: v.string() }),
    tool: v.object({
      type: v.string(),
      prompt: v.optional(v.unknown()),
      dependencies: v.array(v.object({ dependsOnPropertyId: v.string() })),
    }),
  }),
);

/** The columns both firms' matters show, and what adding one records. */
export const matterColumns = async ({
  people,
  request,
  eventsAbout,
  ids,
}: Actors) => {
  const list = async (by: "owner" | "stranger") => {
    const matter = by === "stranger" ? ids.wsB1 : ids.wsA1;
    const shown = await shownBy(
      listColumns,
      shownColumns,
      request(listColumns, {
        by,
        matter,
        method: "GET",
        route: "/v1/properties/:workspaceId",
        params: { workspaceId: matter },
      }),
    );
    return new Set(
      shown.map(({ id, name, status, content, tool }) => ({
        id,
        name,
        status,
        content: content.type,
        filledBy: tool.type,
        readsFrom: tool.dependencies.map(
          ({ dependsOnPropertyId }) => dependsOnPropertyId,
        ),
      })),
    );
  };
  const read = async () => ({
    own: await list("owner"),
    elsewhere: await list("stranger"),
    events: await eventsAbout(AUDIT_RESOURCE_TYPE.PROPERTY),
  });
  const before = await read();
  const added = (...columns: { id: string }[]) => ({
    ...before,
    own: new Set([...before.own, ...columns]),
    events: new Set(
      columns.map(({ id }) => ({
        userId: people.lawyer.userId,
        action: AUDIT_ACTION.CREATE,
        resourceType: AUDIT_RESOURCE_TYPE.PROPERTY,
        resourceId: id,
      })),
    ),
  });
  /** A column a person fills in. */
  const typed = (id: string) => ({
    id,
    name: "Signed on",
    status: "fresh",
    content: "date",
    filledBy: "manual-input",
    readsFrom: [],
  });
  /** A column a model fills from the matter's first one. */
  const extracted = (id: string) => ({
    id,
    name: "Governing law",
    status: "stale",
    content: "text",
    filledBy: "ai-model",
    readsFrom: [ids.propertyA1],
  });
  const wanted = {
    typed: {
      name: "Signed on",
      contentType: "date" as const,
      toolType: "manual-input" as const,
    },
    extracted: (dependsOnPropertyId: string = ids.propertyA1) => ({
      name: "Governing law",
      contentType: "text" as const,
      toolType: "ai-model" as const,
      prompt: "Which law governs it?",
      dependencies: [{ dependsOnPropertyId, condition: null }],
    }),
  };
  return {
    read,
    before,
    added,
    typed,
    extracted,
    wanted,
    seededIds: [...before.own, ...before.elsewhere].map(({ id }) => id),
  };
};
