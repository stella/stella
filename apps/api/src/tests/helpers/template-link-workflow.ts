import { asc, eq } from "drizzle-orm";

import {
  clauses,
  clauseVersions,
  templateClauses,
  templates,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import {
  libraryActor,
  type LibraryFixture,
} from "@/api/tests/helpers/library-rls-actor";

/** A template linking two clauses, each at the version before its current one. */
export const seedTemplateLinks = async (fixture: LibraryFixture) => {
  const { testDb } = fixture;
  const actor = libraryActor(fixture);
  const { organizationId, userId } = actor;
  const templateId = createSafeId<"template">();
  await testDb.insert(templates).values({
    id: templateId,
    organizationId,
    createdBy: userId,
    name: "Agreement",
    fileName: "agreement.docx",
    s3Key: `${organizationId}/templates/${templateId}.docx`,
    sizeBytes: 1,
  });
  const seed = async (slotName: string, sortOrder: number) => {
    const clauseId = createSafeId<"clause">();
    const linked = createSafeId<"clauseVersion">();
    const latest = createSafeId<"clauseVersion">();
    await testDb.insert(clauses).values({
      id: clauseId,
      organizationId,
      createdBy: userId,
      title: slotName,
      body: [{ text: "Two years." }],
      currentVersion: 2,
    });
    await testDb.insert(clauseVersions).values([
      {
        id: linked,
        organizationId,
        clauseId,
        version: 1,
        body: [{ text: "One year." }],
      },
      {
        id: latest,
        organizationId,
        clauseId,
        version: 2,
        body: [{ text: "Two years." }],
      },
    ]);
    const link = {
      id: createSafeId<"templateClause">(),
      clauseId,
      clauseVersionId: linked,
      slotName,
      sortOrder,
    };
    await testDb
      .insert(templateClauses)
      .values({ ...link, organizationId, templateId });
    return { link, latest };
  };
  const first = await seed("term", 0);
  const second = await seed("notice", 1);
  const read = async () => {
    const links = await testDb
      .select({
        id: templateClauses.id,
        clauseId: templateClauses.clauseId,
        clauseVersionId: templateClauses.clauseVersionId,
        slotName: templateClauses.slotName,
        sortOrder: templateClauses.sortOrder,
      })
      .from(templateClauses)
      .where(eq(templateClauses.templateId, templateId))
      .orderBy(asc(templateClauses.sortOrder));
    const events = await actor.eventsOf([
      ...new Set([first.link.id, second.link.id, ...links.map(({ id }) => id)]),
    ]);
    return { links, events: new Set(events) };
  };
  return {
    ...actor,
    templateId,
    first,
    second,
    read,
    before: { links: [first.link, second.link], events: new Set() },
  };
};
