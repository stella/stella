import * as v from "valibot";

import {
  entityViews,
  workspaceViews,
  workspaceViewTemplates,
} from "@/api/db/schema";
import listCrossMatterViews from "@/api/handlers/entity-views/list";
import listTemplates from "@/api/handlers/view-templates/list";
import listTabs from "@/api/handlers/views/list";
import { createSafeId } from "@/api/lib/branded-types";
import type { rlsActors } from "@/api/tests/helpers/rls-actors";
import { shownBy } from "@/api/tests/helpers/rls-actors";

type Actors = Awaited<ReturnType<typeof rlsActors>>;
type Colleague = "lawyer" | "owner";

const shownViews = v.array(
  v.object({
    id: v.string(),
    name: v.string(),
    position: v.number(),
    layout: v.object({
      type: v.string(),
      hiddenProperties: v.array(v.string()),
    }),
  }),
);

const base = {
  version: 1 as const,
  filters: [],
  sorts: [],
  hiddenProperties: [],
  calculations: [],
};

/** A table that hides one of its columns, and a layout of every other kind
 *  these tests send. */
export const LAYOUT = {
  table: {
    ...base,
    type: "table" as const,
    hiddenProperties: ["_status"],
    columnOrder: [],
    columnPinning: [],
  },
  files: { ...base, type: "filesystem" as const },
  overview: { ...base, type: "overview" as const },
};
export const TABLE_SHOWN = { type: "table", hiddenProperties: ["_status"] };

/** Saved views of the first organization's people: the tabs of its matter and
 *  each person's own views across matters. */
export const savedViews = ({ people, request, ids, testDb }: Actors) => {
  const shown = (id: string, name: string, position: number) => ({
    id,
    name,
    position,
    layout: { type: "filesystem", hiddenProperties: [] },
  });
  const tab = async (name: string, position: number) => {
    const id = createSafeId<"workspaceView">();
    await testDb.insert(workspaceViews).values({
      id,
      workspaceId: ids.wsA1,
      name,
      position,
      layout: LAYOUT.files,
    });
    return { ...shown(id, name, position), id };
  };
  const ownView = async (by: Colleague, name: string, position: number) => {
    const id = createSafeId<"workspaceView">();
    const { organizationId, userId } = people[by];
    await testDb.insert(entityViews).values({
      id,
      organizationId,
      userId,
      name,
      position,
      layout: { ...LAYOUT.table, hiddenProperties: [] },
    });
    return {
      ...shown(id, name, position),
      id,
      layout: { type: "table", hiddenProperties: [] },
    };
  };
  const template = async (by: Colleague, name: string) => {
    const { organizationId, userId } = people[by];
    const id = createSafeId<"workspaceViewTemplate">();
    await testDb
      .insert(workspaceViewTemplates)
      .values({ id, organizationId, userId, name, layout: LAYOUT.files });
    return { id, name, layoutType: "filesystem" };
  };

  const tabs = async () =>
    await shownBy(
      listTabs,
      shownViews,
      request(listTabs, {
        by: "owner",
        matter: ids.wsA1,
        method: "GET",
        route: "/v1/views/:workspaceId",
        params: { workspaceId: ids.wsA1 },
      }),
    );
  const ownViews = async (by: Colleague) => {
    const { items } = await shownBy(
      listCrossMatterViews,
      v.object({ items: shownViews }),
      request(listCrossMatterViews, {
        by,
        method: "GET",
        route: "/v1/entity-views",
      }),
    );
    return items;
  };
  /** One of the lawyer's views whole, with the time it was stored at. */
  const storedView = async (viewId: string) => {
    const { items } = await shownBy(
      listCrossMatterViews,
      v.object({ items: v.array(v.looseObject({ id: v.string() })) }),
      request(listCrossMatterViews, {
        by: "lawyer",
        method: "GET",
        route: "/v1/entity-views",
      }),
    );
    return items.find(({ id }) => id === viewId);
  };
  const templates = async (by: Colleague) =>
    new Set(
      await shownBy(
        listTemplates,
        v.array(
          v.object({
            id: v.string(),
            name: v.string(),
            layoutType: v.string(),
          }),
        ),
        request(listTemplates, {
          by,
          matter: ids.wsA1,
          method: "GET",
          route: "/v1/view-templates/:workspaceId",
          params: { workspaceId: ids.wsA1 },
        }),
      ),
    );

  return { tab, ownView, template, tabs, ownViews, storedView, templates };
};
