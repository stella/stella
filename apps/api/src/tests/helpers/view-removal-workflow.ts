import { eq } from "drizzle-orm";

import {
  entities,
  entityViews,
  workspaceViews,
  workspaceViewTemplates,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type { ViewLayout } from "@/api/lib/views-schema";
import {
  type DefinitionFixture,
  withDefinitionWorkflow,
} from "@/api/tests/helpers/definition-workflow";

const seedViews = async ({
  db,
  organizationId,
  actorUserId,
  workspaceId,
  internId,
  events,
  context,
}: DefinitionFixture) => {
  const layout = {
    version: 1,
    type: "kanban",
    filters: [],
    sorts: [],
    hiddenProperties: [],
    calculations: [],
  } as const satisfies ViewLayout;
  const personal = { userId: actorUserId, name: "Lease review", layout };
  const target = {
    ...personal,
    id: createSafeId<"workspaceView">(),
    position: 0,
  };
  const sibling = {
    ...personal,
    id: createSafeId<"workspaceView">(),
    name: "Signing",
    position: 1,
  };
  const colleague = {
    ...target,
    id: createSafeId<"workspaceView">(),
    userId: internId,
  };
  const views = [target, sibling, colleague];
  await db
    .insert(entityViews)
    .values(views.map((view) => ({ ...view, organizationId })));
  const template = { ...personal, id: createSafeId<"workspaceViewTemplate">() };
  const otherTemplate = {
    ...personal,
    id: createSafeId<"workspaceViewTemplate">(),
    name: "Closing",
  };
  const colleagueTemplate = {
    ...personal,
    id: createSafeId<"workspaceViewTemplate">(),
    userId: internId,
  };
  const templates = [template, otherTemplate, colleagueTemplate];
  await db
    .insert(workspaceViewTemplates)
    .values(templates.map((row) => ({ ...row, organizationId })));
  const copy = {
    id: createSafeId<"workspaceView">(),
    name: template.name,
    layout: template.layout,
    position: 0,
  };
  await db.insert(workspaceViews).values({ ...copy, workspaceId });
  const folder = {
    id: createSafeId<"entity">(),
    kind: "folder",
    name: "Lease agreements",
  } as const;
  await db.insert(entities).values({ ...folder, workspaceId });
  const read = async () => ({
    audits: await events(),
    views: new Set(
      await db
        .select({
          id: entityViews.id,
          userId: entityViews.userId,
          name: entityViews.name,
          layout: entityViews.layout,
          position: entityViews.position,
        })
        .from(entityViews)
        .where(eq(entityViews.organizationId, organizationId)),
    ),
    templates: new Set(
      await db
        .select({
          id: workspaceViewTemplates.id,
          userId: workspaceViewTemplates.userId,
          name: workspaceViewTemplates.name,
          layout: workspaceViewTemplates.layout,
        })
        .from(workspaceViewTemplates)
        .where(eq(workspaceViewTemplates.organizationId, organizationId)),
    ),
    copies: await db
      .select({
        id: workspaceViews.id,
        name: workspaceViews.name,
        layout: workspaceViews.layout,
        position: workspaceViews.position,
      })
      .from(workspaceViews)
      .where(eq(workspaceViews.workspaceId, workspaceId)),
    records: await db
      .select({ id: entities.id, kind: entities.kind, name: entities.name })
      .from(entities)
      .where(eq(entities.workspaceId, workspaceId)),
  });
  const before = {
    audits: [],
    views: new Set(views),
    templates: new Set(templates),
    copies: [copy],
    records: [folder],
  };
  return {
    context,
    actorUserId,
    workspaceId,
    read,
    before,
    target,
    sibling,
    colleague,
    template,
    otherTemplate,
    colleagueTemplate,
  };
};

export const withViewRemovalWorkflow = async (
  databaseUrl: string,
  run: (fixture: Awaited<ReturnType<typeof seedViews>>) => Promise<void>,
  surface: "entity-view" | "template",
) =>
  await withDefinitionWorkflow(
    databaseUrl,
    async (fixture) => await run(await seedViews(fixture)),
    surface === "template"
      ? { scope: "matter", replay: "idempotent" }
      : { scope: "organization", replay: "missing" },
  );
