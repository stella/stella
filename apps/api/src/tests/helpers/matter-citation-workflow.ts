import { spyOn } from "bun:test";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import {
  caseLawDecisions,
  caseLawMatterLinks,
  legislationDocuments,
  legislationMatterLinks,
  legislationSources,
} from "@/api/db/schema";
import listProvisions from "@/api/handlers/legislation/matter-links/list";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import * as publicLaw from "@/api/lib/public-law-read-db";
import type { rlsActors } from "@/api/tests/helpers/rls-actors";
import { shownBy } from "@/api/tests/helpers/rls-actors";
import { testTransaction } from "@/api/tests/helpers/test-transaction";

type Actors = Awaited<ReturnType<typeof rlsActors>>;

/** The decisions both firms' matters cite. The first firm's matter starts with
 *  one, the other firm's with another; a third is cited nowhere. */
export const citedDecisions = async ({
  people,
  eventsAbout,
  ids,
  testDb,
}: Actors) => {
  const uncited = createSafeId<"caseLawDecision">();
  await testDb.insert(caseLawDecisions).values({
    id: uncited,
    sourceId: ids.caseLawSourceId,
    caseNumber: "1 C 1/2026",
    court: "Test Court",
    country: "CZE",
    language: "cs",
  });
  const rows = async () =>
    await testDb
      .select({
        id: caseLawMatterLinks.id,
        decisionId: caseLawMatterLinks.decisionId,
        workspaceId: caseLawMatterLinks.workspaceId,
        note: caseLawMatterLinks.note,
        linkedBy: caseLawMatterLinks.linkedBy,
      })
      .from(caseLawMatterLinks);
  const read = async () => ({
    links: new Set(await rows()),
    events: await eventsAbout(AUDIT_RESOURCE_TYPE.CASE_LAW_MATTER_LINK),
  });
  const before = await read();
  const cited = (decisionId: string, note: string | null = null) => ({
    decisionId,
    workspaceId: ids.wsA1,
    note,
    linkedBy: people.lawyer.userId,
  });
  return {
    uncited,
    read,
    before,
    cited,
    seededIds: Array.from(before.links, ({ id }) => id),
    added: (link: ReturnType<typeof cited> & { id: string }) => ({
      links: new Set([...before.links, link]),
      events: new Set([
        {
          userId: people.lawyer.userId,
          action: AUDIT_ACTION.CREATE,
          resourceType: AUDIT_RESOURCE_TYPE.CASE_LAW_MATTER_LINK,
          resourceId: link.id,
        },
      ]),
    }),
    storedAt: async (id: string) => {
      const link = await testDb.query.caseLawMatterLinks.findFirst({
        where: { id: { eq: toSafeId<"caseLawMatterLink">(id) } },
        columns: { createdAt: true },
      });
      return { createdAt: link?.createdAt ?? new Date(Number.NaN) };
    },
  };
};

/** Serves public statutes from the test database. It has one connection, so a
 *  read made while a write is open joins that write instead of waiting for it. */
export const servePublicStatutes = (testDb: Actors["testDb"]) => {
  const transaction = testDb.transaction.bind(testDb);
  let open: Parameters<Parameters<typeof transaction>[0]>[0] | undefined;
  const writes = spyOn(testDb, "transaction").mockImplementation(
    async (run, config) =>
      await transaction(async (tx) => {
        open = tx;
        try {
          return await run(tx);
        } finally {
          open = undefined;
        }
      }, config),
  );
  const reads = spyOn(publicLaw, "publicLawReadDb").mockImplementation(
    async (read) =>
      open === undefined
        ? await transaction(async (tx) => await read(testTransaction(tx)))
        : await read(testTransaction(open)),
  );
  return {
    [Symbol.dispose]: () => {
      writes.mockRestore();
      reads.mockRestore();
    },
  };
};

const STATUTE = {
  statuteId: "CZ/example/1",
  jurisdiction: "CZE" as const,
  version: "2025-01-01",
};

/** A statute with two provisions, and the provisions both firms' matters
 *  cite. */
export const citedProvisions = async ({
  people,
  request,
  eventsAbout,
  ids,
  testDb,
}: Actors) => {
  const sourceId = createSafeId<"legislationSource">();
  const documentId = createSafeId<"legislationDocument">();
  await testDb
    .insert(legislationSources)
    .values({ id: sourceId, adapterKey: sourceId, name: "Example statutes" });
  await testDb.insert(legislationDocuments).values({
    id: documentId,
    sourceId,
    eli: STATUTE.statuteId,
    title: "Example Act",
    country: STATUTE.jurisdiction,
    language: "cs",
    versionValidFrom: STATUTE.version,
    documentAst: {
      version: 1,
      source: { system: "test", documentId: "", webUrl: "", printUrl: "" },
      metadata: {
        caseNumber: null,
        ecli: null,
        court: null,
        decisionDate: null,
        decisionType: null,
        keywords: [],
        statutes: [],
      },
      blocks: ["p1", "p2"].map((id) => ({
        id,
        type: "paragraph" as const,
        anchorId: id,
        inlines: [{ text: "Provision", type: "text" as const }],
        plainText: "Provision",
      })),
    },
  });
  const listed = async <
    const TSchema extends v.GenericSchema<unknown, unknown>,
  >(
    by: "owner" | "stranger",
    link: TSchema,
  ) => {
    const matter = by === "stranger" ? ids.wsB1 : ids.wsA1;
    const { links } = await shownBy(
      listProvisions,
      v.object({ links: v.array(link) }),
      request(listProvisions, {
        by,
        matter,
        method: "GET",
        route: "/v1/legislation/matter-links/:workspaceId",
        params: { workspaceId: matter },
      }),
    );
    return links;
  };
  const shown = v.object({
    statuteTitle: v.string(),
    statuteId: v.string(),
    provisionId: v.string(),
    appliedVersion: v.string(),
  });
  const whole = v.looseObject({ id: v.string(), provisionId: v.string() });
  return {
    /** What a lawyer sends to cite one provision. */
    wanted: (provisionId: string) => ({ ...STATUTE, provisionId }),
    read: async () => {
      const own = await listed("owner", whole);
      const known = new Set(own.map(({ id }) => id));
      const events = await eventsAbout(
        AUDIT_RESOURCE_TYPE.LEGISLATION_MATTER_LINK,
      );
      return {
        own: new Set(await listed("owner", shown)),
        elsewhere: await listed("stranger", shown),
        recorded: Array.from(events, ({ userId, action, resourceId }) => ({
          userId,
          action,
          isListed: known.has(resourceId),
        })),
      };
    },
    shownAs: (provisionId: string) => ({
      statuteTitle: "Example Act",
      statuteId: STATUTE.statuteId,
      provisionId,
      appliedVersion: STATUTE.version,
    }),
    recorded: {
      userId: people.lawyer.userId,
      action: AUDIT_ACTION.CREATE,
      isListed: true,
    },
    /** One provision's stored link whole. */
    stored: async (provisionId: string) => {
      const [link] = await testDb
        .select()
        .from(legislationMatterLinks)
        .where(eq(legislationMatterLinks.provisionId, provisionId));
      return link;
    },
  };
};
