import * as v from "valibot";

import { LIST_ITEM_TYPE } from "@stll/api-contract/entity-options";

import {
  entities,
  entityVersions,
  legalListGenerationCandidates,
  legalListGenerationCandidateSources,
  legalListGenerationRuns,
  legalListGenerationSources,
  legalListItems,
  legalListItemSources,
  legalLists,
} from "@/api/db/schema";
import readCandidates from "@/api/handlers/lists/generation-candidates/list";
import readGenerations from "@/api/handlers/lists/generations/list";
import readItems from "@/api/handlers/lists/items/list";
import readSources from "@/api/handlers/lists/items/sources/list";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import {
  LEGAL_LISTS_FEATURE_ID,
  LIST_VERIFICATION_FEATURE_ID,
} from "@/api/lib/feature-access/registry";
import type { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import type { testModelAdmission } from "@/api/tests/helpers/model-dispatch-admission";
import { type rlsActors, shownBy } from "@/api/tests/helpers/rls-actors";

type Actors = Awaited<ReturnType<typeof rlsActors>>;
type Person = keyof Actors["people"];

/** What a request that asks a model brings along; the others name neither. */
export type ModelAccess = {
  getOrgAISettings: ReturnType<typeof createTestOrgAISettingsGetter>;
  modelAdmission: ReturnType<typeof testModelAdmission>;
};

const shownItems = v.object({
  items: v.array(
    v.object({
      id: v.string(),
      name: v.string(),
      itemType: v.nullable(v.string()),
      sectionId: v.nullable(v.string()),
      position: v.string(),
      description: v.nullable(v.string()),
      reviewStatus: v.string(),
    }),
  ),
});
const shownSources = v.object({
  items: v.array(
    v.object({
      id: v.string(),
      sourceEntityId: v.string(),
      sourceEntityVersionId: v.string(),
      locator: v.unknown(),
      quote: v.nullable(v.string()),
      verificationStatus: v.string(),
      verifiedBy: v.nullable(v.string()),
    }),
  ),
});
const shownRuns = v.object({
  items: v.array(
    v.object({ id: v.string(), status: v.string(), instruction: v.string() }),
  ),
});
const shownCandidates = v.object({
  runStatus: v.string(),
  items: v.array(
    v.object({
      id: v.string(),
      name: v.string(),
      itemType: v.string(),
      status: v.string(),
      acceptedEntityId: v.nullable(v.string()),
      sources: v.array(
        v.object({
          sourceEntityId: v.string(),
          sourceEntityVersionId: v.string(),
          quote: v.nullable(v.string()),
        }),
      ),
    }),
  ),
});

/** The first matter's chronology, with two facts on it. */
export const matterList = async ({ people, request, ids, testDb }: Actors) => {
  const listId = createSafeId<"legalList">();
  const createdBy = people.owner.userId;
  await testDb.insert(legalLists).values({
    id: listId,
    workspaceId: ids.wsA1,
    name: "Chronology",
    createdBy,
  });
  const add = async (name: string, position: string) => {
    const id = createSafeId<"entity">();
    await testDb.insert(entities).values({
      id,
      workspaceId: ids.wsA1,
      kind: "task",
      listItemType: LIST_ITEM_TYPE.FACT,
      name,
      createdBy,
    });
    await testDb.insert(legalListItems).values({
      entityId: id,
      workspaceId: ids.wsA1,
      listId,
      position,
      addedBy: createdBy,
    });
    return {
      id,
      name,
      itemType: LIST_ITEM_TYPE.FACT,
      sectionId: null,
      position,
      description: null,
      reviewStatus: "unreviewed",
    };
  };
  const item = await add("The lease was signed", "a");
  const beside = await add("The rent was paid", "b");
  const cited = {
    sourceEntityId: ids.entityA1,
    sourceEntityVersionId: ids.entityVersionA1,
  };

  const cite = async (itemEntityId: SafeId<"entity">, quote: string) => {
    const source = {
      id: createSafeId<"legalListItemSource">(),
      ...cited,
      locator: { type: "document" as const },
      quote,
      verificationStatus: "unverified" as const,
      verifiedBy: null,
    };
    await testDb.insert(legalListItemSources).values({
      ...source,
      workspaceId: ids.wsA1,
      listId,
      itemEntityId,
      createdBy,
    });
    return source;
  };

  /** A run waiting for candidates, or holding the two it was handed. */
  const generate = async (names: readonly string[]) => {
    const runId = createSafeId<"legalListGenerationRun">();
    const scope = { workspaceId: ids.wsA1, listId, runId };
    await testDb.insert(legalListGenerationRuns).values({
      id: runId,
      workspaceId: ids.wsA1,
      listId,
      organizationId: ids.orgA,
      status: names.length === 0 ? "running" : "review",
      instruction: "List every payment",
      requestedBy: createdBy,
    });
    await testDb.insert(legalListGenerationSources).values({
      id: createSafeId<"legalListGenerationSource">(),
      ...scope,
      ...cited,
    });
    const candidates = names.map((name) => ({
      id: createSafeId<"legalListGenerationCandidate">(),
      name,
      itemType: LIST_ITEM_TYPE.FACT,
      status: "pending" as const,
      acceptedEntityId: null,
      sources: [{ ...cited, quote: name }],
    }));
    for (const [position, { id, name, itemType }] of candidates.entries()) {
      await testDb
        .insert(legalListGenerationCandidates)
        .values({ id, ...scope, position, name, itemType });
      await testDb.insert(legalListGenerationCandidateSources).values({
        id: createSafeId<"legalListGenerationCandidateSource">(),
        ...scope,
        candidateId: id,
        ...cited,
        locator: { type: "document" },
        quote: name,
      });
    }
    return { runId, candidates };
  };

  const send = <Input>(
    subject: { handler: (input: Input) => unknown },
    {
      by,
      method,
      path,
      params,
      ...fields
    }: {
      by: Person;
      method: "GET" | "PATCH" | "POST";
      path: string;
      params?: Record<string, string>;
      body?: unknown;
      query?: Record<string, string>;
    } & Partial<ModelAccess>,
  ) => {
    const matter = by === "stranger" ? ids.wsB1 : ids.wsA1;
    return request(subject, {
      features: [LEGAL_LISTS_FEATURE_ID, LIST_VERIFICATION_FEATURE_ID],
      by,
      matter,
      method,
      route: `/v1/lists/:workspaceId${path}`,
      params: { workspaceId: matter, ...params },
      ...fields,
    });
  };

  /** The list as a colleague on the matter opens it. */
  const items = async () => {
    const shown = await shownBy(
      readItems,
      shownItems,
      send(readItems, {
        by: "owner",
        method: "GET",
        path: "/:listId/items",
        params: { listId },
        query: {},
      }),
    );
    return shown.items;
  };
  const sources = async (itemEntityId: string) => {
    const shown = await shownBy(
      readSources,
      shownSources,
      send(readSources, {
        by: "owner",
        method: "GET",
        path: "/:listId/items/:itemEntityId/sources",
        params: { listId, itemEntityId },
        query: {},
      }),
    );
    return shown.items;
  };
  const runs = async () => {
    const shown = await shownBy(
      readGenerations,
      shownRuns,
      send(readGenerations, {
        by: "owner",
        method: "GET",
        path: "/:listId/generations",
        params: { listId },
        query: {},
      }),
    );
    return shown.items;
  };
  const proposals = async (runId: string) =>
    await shownBy(
      readCandidates,
      shownCandidates,
      send(readCandidates, {
        by: "owner",
        method: "GET",
        path: "/:listId/generations/:runId/candidates",
        params: { listId, runId },
        query: {},
      }),
    );

  // A second document of the matter, for a version that belongs to another one.
  const otherEntityId = createSafeId<"entity">();
  const otherVersionId = createSafeId<"entityVersion">();
  await testDb.insert(entities).values({
    id: otherEntityId,
    workspaceId: ids.wsA1,
    kind: "document",
    name: "Other",
  });
  await testDb.insert(entityVersions).values({
    id: otherVersionId,
    workspaceId: ids.wsA1,
    entityId: otherEntityId,
  });

  return {
    listId,
    otherVersionId,
    item,
    beside,
    cited,
    cite,
    generate,
    send,
    items,
    sources,
    runs,
    proposals,
  };
};
