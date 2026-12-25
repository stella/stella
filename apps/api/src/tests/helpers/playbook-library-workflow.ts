import * as v from "valibot";

import { documentTypes } from "@/api/db/schema";
import openPlaybook from "@/api/handlers/playbooks/get";
import listPlaybooks from "@/api/handlers/playbooks/list";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { rlsActors } from "@/api/tests/helpers/rls-actors";
import { shownBy } from "@/api/tests/helpers/rls-actors";

type Actors = Awaited<ReturnType<typeof rlsActors>>;
type Reader = "intern" | "stranger";

const listed = v.object({ items: v.array(v.object({ id: v.string() })) });
const opened = v.object({
  id: v.string(),
  name: v.string(),
  description: v.nullable(v.string()),
  scope: v.unknown(),
  status: v.string(),
  positions: v.object({
    items: v.array(v.object({ issue: v.string(), sourceId: v.string() })),
  }),
});

const shownPlaybook = v.object({
  ...opened.entries,
  positions: opened.entries.positions.entries.items,
});

/** The playbooks both firms can open, read by people who did not write them. */
export const playbookLibrary = async ({
  people,
  request,
  eventsAbout,
  testDb,
}: Actors) => {
  const open = async (by: Reader, playbookId: string) =>
    await shownBy(
      openPlaybook,
      opened,
      request(openPlaybook, {
        by,
        method: "GET",
        route: "/v1/playbooks/:playbookId",
        params: { playbookId: toSafeId<"playbookDefinition">(playbookId) },
      }),
    );
  const library = async (by: Reader) => {
    const { items } = await shownBy(
      listPlaybooks,
      listed,
      request(listPlaybooks, {
        by,
        method: "GET",
        route: "/v1/playbooks",
        query: {},
      }),
    );
    const shown = await Promise.all(
      items.map(async ({ id }) => await open(by, id)),
    );
    return new Set(
      shown.map(({ positions, ...playbook }) => ({
        ...playbook,
        positions: positions.items,
      })),
    );
  };
  const read = async () => ({
    own: await library("intern"),
    elsewhere: await library("stranger"),
    events: await eventsAbout(AUDIT_RESOURCE_TYPE.PLAYBOOK),
  });
  const before = await read();
  return {
    read,
    before,
    open,
    seededIds: [...before.own, ...before.elsewhere].map(({ id }) => id),
    added: (playbook: v.InferOutput<typeof shownPlaybook>) => ({
      ...before,
      own: new Set([...before.own, playbook]),
      events: new Set([
        ...before.events,
        {
          userId: people.lawyer.userId,
          action: AUDIT_ACTION.CREATE,
          resourceType: AUDIT_RESOURCE_TYPE.PLAYBOOK,
          resourceId: playbook.id,
        },
      ]),
    }),
    /** A document type of the first firm that a playbook may be scoped to. */
    classify: async (key: string) => {
      await testDb.insert(documentTypes).values({
        id: createSafeId<"documentType">(),
        organizationId: people.owner.organizationId,
        key,
        label: key,
      });
    },
  };
};
