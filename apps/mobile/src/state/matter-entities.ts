import { panic, Result } from "better-result";
import * as v from "valibot";

import { ENTITY_KINDS } from "@stll/api-contract";
import { documentFormat } from "@stll/api-contract/document-format";
import type { DocumentFormat } from "@stll/api-contract/document-format";
import { CALENDAR_METADATA_DATE } from "@stll/api-contract/entity-views";

import type { Fetch } from "@/connection/http";
import type { AccessTokenSource } from "@/connection/session";
import { requestApi } from "@/state/api-request";
import type { ApiError } from "@/state/api-request";

/** Enough rows to fill a phone screen twice; the rest arrive on "load more". */
export const ENTITY_PAGE_SIZE = 50;

const entitiesPath = (workspaceId: string) =>
  `/v1/entities/${encodeURIComponent(workspaceId)}/query`;

export const entityPath = (workspaceId: string, entityId: string) =>
  `/v1/entities/${encodeURIComponent(workspaceId)}/entity/${encodeURIComponent(entityId)}`;

/**
 * Only what a row shows. `kind` stays a string: a newer server may list a
 * kind this build has never seen, and such a row is left out rather than
 * failing the whole page.
 */
const entityRowSchema = v.object({
  entityId: v.pipe(v.string(), v.minLength(1)),
  kind: v.string(),
  readOnly: v.optional(v.boolean()),
  name: v.nullable(v.string()),
  createdAt: v.string(),
  updatedAt: v.nullish(v.string()),
  status: v.nullish(v.string()),
  createdBy: v.nullish(v.string()),
  /** The folder it sits in, or none at the matter's top level. */
  parentId: v.nullish(v.string()),
  /** The one column asked for: the documents column, whose file names the type. */
  fields: v.optional(
    v.array(
      v.object({
        propertyId: v.string(),
        content: v.nullish(
          v.looseObject({
            type: v.string(),
            mimeType: v.optional(v.string()),
            fileName: v.optional(v.string()),
          }),
        ),
      }),
    ),
    [],
  ),
});

const entityPageSchema = v.object({
  items: v.array(entityRowSchema),
  nextCursor: v.nullable(v.string()),
});

type EntityRow = v.InferOutput<typeof entityRowSchema>;

/**
 * A row as the screen shows it: a document carries its file's format (its
 * mark, and its tag such as "PDF" or "DOCX"), read from the matter's
 * documents column.
 */
export type MatterEntity = Omit<EntityRow, "fields"> & {
  readonly format?: DocumentFormat | undefined;
};

const toMatterEntity = (
  { fields, ...row }: EntityRow,
  fileFieldId: string | null,
): MatterEntity => {
  const file =
    fileFieldId === null
      ? undefined
      : fields.find((field) => field.propertyId === fileFieldId)?.content;
  return file?.type === "file"
    ? { ...row, format: documentFormat(file.mimeType, file.fileName) }
    : row;
};

export type KnownEntityKind = "folder" | "document" | "task";

/** The kinds this build can name; any other kind is shown without one. */
export const isKnownEntityKind = (kind: string): kind is KnownEntityKind =>
  kind === "folder" || kind === "document" || kind === "task";

export const MATTER_FILTERS = ["all", "documents", "folders", "tasks"] as const;
export type MatterFilter = (typeof MATTER_FILTERS)[number];

// Filter before pagination, keeping the folder tree navigable for documents.
const excludedKinds = {
  all: ENTITY_KINDS.filter((kind) => !isKnownEntityKind(kind)),
  documents: ENTITY_KINDS.filter(
    (kind) => kind !== "document" && kind !== "folder",
  ),
  folders: ENTITY_KINDS.filter((kind) => kind !== "folder"),
  tasks: ENTITY_KINDS.filter((kind) => kind !== "task"),
} satisfies Record<MatterFilter, readonly string[]>;

export type EntityPage = {
  readonly items: MatterEntity[];
  readonly nextCursor: string | null;
};

/**
 * One page of a matter's documents, folders and tasks, in the matter's own
 * order. Chat messages and links are entities too, but not this screen's.
 */
export const listMatterEntities = async ({
  fetch,
  source,
  workspaceId,
  cursor,
  filter,
  fileFieldId,
}: {
  readonly fetch: Fetch;
  readonly source: AccessTokenSource;
  readonly workspaceId: string;
  readonly cursor: string | null;
  readonly filter: MatterFilter;
  /** The matter's documents column, when known: the one column asked for. */
  readonly fileFieldId: string | null;
}): Promise<Result<EntityPage, ApiError>> =>
  await Result.gen(async function* () {
    const page = yield* Result.await(
      requestApi({
        fetch,
        source,
        path: entitiesPath(workspaceId),
        schema: entityPageSchema,
        body: {
          limit: ENTITY_PAGE_SIZE,
          excludedKinds: excludedKinds[filter],
          // The built-in fields, and the documents column for each file's type.
          fieldMode: "visible",
          fieldIds: fileFieldId === null ? [] : [fileFieldId],
          ...(cursor === null ? {} : { cursor }),
        },
      }),
    );
    return Result.ok({
      items: page.items.map((row) => toMatterEntity(row, fileFieldId)),
      nextCursor: page.nextCursor,
    });
  });

/** The matter's documents changed last, wherever their folders are. */
export const listRecentDocuments = async ({
  fetch,
  fileFieldId,
  limit,
  source,
  workspaceId,
}: {
  readonly fetch: Fetch;
  readonly fileFieldId: string | null;
  readonly limit: number;
  readonly source: AccessTokenSource;
  readonly workspaceId: string;
}): Promise<Result<MatterEntity[], ApiError>> =>
  await Result.gen(async function* () {
    const page = yield* Result.await(
      requestApi({
        fetch,
        source,
        path: entitiesPath(workspaceId),
        schema: entityPageSchema,
        body: {
          limit,
          excludedKinds: ENTITY_KINDS.filter((kind) => kind !== "document"),
          fieldMode: "visible",
          fieldIds: fileFieldId === null ? [] : [fileFieldId],
          sorts: [{ propertyId: CALENDAR_METADATA_DATE.UPDATED, desc: true }],
        },
      }),
    );
    return Result.ok(page.items.map((row) => toMatterEntity(row, fileFieldId)));
  });

/** Pages joined in order; a row a later page repeats keeps its first place. */
export const appendEntityPage = (
  loaded: readonly MatterEntity[],
  page: EntityPage,
): MatterEntity[] => {
  const seen = new Set(loaded.map((entity) => entity.entityId));
  return [
    ...loaded,
    ...page.items.filter((entity) => !seen.has(entity.entityId)),
  ];
};

/**
 * What the matter screen holds: every row loaded so far, where the next page
 * starts, and why the last request failed, if it did. A failed "load more"
 * keeps the rows already shown.
 */
export type EntitiesLoad = {
  readonly loadedAt: number;
  readonly entities: readonly MatterEntity[];
  readonly nextCursor: string | null;
  readonly error: ApiError | null;
};

export const EMPTY_ENTITIES_LOAD: EntitiesLoad = {
  loadedAt: 0,
  entities: [],
  nextCursor: null,
  error: null,
};

/** The load after one more page request answered with `result`. */
export const applyEntityPage = (
  previous: EntitiesLoad,
  result: Result<EntityPage, ApiError>,
  loadedAt: number,
): EntitiesLoad =>
  result.isOk()
    ? {
        loadedAt,
        entities: appendEntityPage(previous.entities, result.value),
        nextCursor: result.value.nextCursor,
        error: null,
      }
    : { ...previous, loadedAt, error: result.error };

type EntitySectionKey = "documents" | "tasks";

/**
 * One row of a section. A document or folder sits `depth` folders below the
 * matter's top level; a folder says whether it is open.
 */
type EntityTreeRow =
  | {
      readonly type: "folder";
      readonly entity: MatterEntity;
      readonly depth: number;
      readonly open: boolean;
    }
  | {
      readonly type: "item";
      readonly entity: MatterEntity;
      readonly depth: number;
    };

export type EntitySection = {
  readonly key: EntitySectionKey;
  readonly data: EntityTreeRow[];
};

const SECTION_OF_KIND: Readonly<Record<string, EntitySectionKey>> = {
  folder: "documents",
  document: "documents",
  task: "tasks",
};

/**
 * Documents as the web's tree: at each level folders first, then documents,
 * each in the order the server listed them, and an open folder's contents
 * under it. A row whose folder is not loaded (yet) sits at the top level, so
 * paging never hides a document. Tasks follow, flat. Empty sections are left
 * out; kinds this build does not know are too.
 */
export const entitySections = (
  entities: readonly MatterEntity[],
  openFolders: ReadonlySet<string>,
): EntitySection[] => {
  const tasks: EntityTreeRow[] = [];
  const documents: MatterEntity[] = [];
  for (const entity of entities) {
    const section = SECTION_OF_KIND[entity.kind];
    if (section === "tasks") {
      tasks.push({ type: "item", entity, depth: 0 });
    } else if (section === "documents") {
      documents.push(entity);
    }
  }
  const folderIds = new Set(
    documents
      .filter((entity) => entity.kind === "folder")
      .map((entity) => entity.entityId),
  );
  const childrenOf = new Map<string | null, MatterEntity[]>();
  for (const entity of documents) {
    const parent =
      entity.parentId !== null &&
      entity.parentId !== undefined &&
      entity.parentId !== entity.entityId &&
      folderIds.has(entity.parentId)
        ? entity.parentId
        : null;
    const siblings = childrenOf.get(parent) ?? [];
    siblings.push(entity);
    childrenOf.set(parent, siblings);
  }
  // Folders that name each other as parents are reached from nowhere; they
  // move to the top level so no row is ever hidden.
  const reachable = new Set<string>();
  const reach = (parent: string | null) => {
    for (const entity of childrenOf.get(parent) ?? []) {
      if (!reachable.has(entity.entityId)) {
        reachable.add(entity.entityId);
        reach(entity.entityId);
      }
    }
  };
  reach(null);
  for (const entity of documents) {
    if (!reachable.has(entity.entityId)) {
      const roots = childrenOf.get(null) ?? [];
      roots.push(entity);
      childrenOf.set(null, roots);
      reachable.add(entity.entityId);
      reach(entity.entityId);
    }
  }
  const tree: EntityTreeRow[] = [];
  // A folder is listed once even if the data names a cycle of parents.
  const listed = new Set<string>();
  const addLevel = (parent: string | null, depth: number) => {
    const siblings = childrenOf.get(parent) ?? [];
    const ordered = [
      ...siblings.filter((entity) => entity.kind === "folder"),
      ...siblings.filter((entity) => entity.kind !== "folder"),
    ];
    for (const entity of ordered) {
      if (listed.has(entity.entityId)) {
        continue;
      }
      listed.add(entity.entityId);
      if (entity.kind !== "folder") {
        tree.push({ type: "item", entity, depth });
        continue;
      }
      const open = openFolders.has(entity.entityId);
      tree.push({ type: "folder", entity, depth, open });
      if (open) {
        addLevel(entity.entityId, depth + 1);
      }
    }
  };
  addLevel(null, 0);
  return [
    { key: "documents" as const, data: tree },
    { key: "tasks" as const, data: tasks },
  ].filter((section) => section.data.length > 0);
};

type MatterRequest = {
  fetch: Fetch;
  source: AccessTokenSource;
  workspaceId: string;
};

const folderSchema = v.object({
  id: v.string(),
  name: v.nullable(v.string()),
  parentId: v.nullable(v.string()),
});

export type MatterFolder = v.InferOutput<typeof folderSchema>;

export const listFileDestinations = async ({
  workspaceId,
  cursor,
  ...request
}: MatterRequest & { cursor: string | null }) =>
  await requestApi({
    ...request,
    path: `/v1/entities/${encodeURIComponent(workspaceId)}/folders${cursor === null ? "" : `?cursor=${encodeURIComponent(cursor)}`}`,
    schema: v.object({
      items: v.array(folderSchema),
      nextCursor: v.nullable(v.string()),
    }),
  });

/** A parent moved later can be on a newer page. Never label that child as top-level. */
export const folderTrail = (
  folder: MatterFolder,
  byId: ReadonlyMap<string, MatterFolder>,
  untitled: string,
) => {
  const segments: string[] = [];
  const seen = new Set([folder.id]);
  let id = folder.parentId;
  while (id !== null) {
    const parent = byId.get(id);
    if (!parent || seen.has(id)) {
      segments.push("…");
      break;
    }
    seen.add(id);
    segments.push(parent.name || untitled);
    id = parent.parentId;
  }
  return segments.toReversed().join(" / ");
};

export type FileChange =
  { type: "rename"; name: string } | { type: "move"; parentId: string | null };

export const changeMatterFile = async ({
  workspaceId,
  entityId,
  change,
  ...request
}: MatterRequest & { entityId: string; change: FileChange }) => {
  const path = `/v1/entities/${encodeURIComponent(workspaceId)}/${change.type}`;
  switch (change.type) {
    case "rename":
      return await requestApi({
        ...request,
        path,
        method: "PATCH",
        body: { entityId, name: change.name },
        schema: v.object({ entityId: v.literal(entityId), name: v.string() }),
      });
    case "move":
      return await requestApi({
        ...request,
        path,
        method: "PATCH",
        body: { entityId, parentId: change.parentId },
        schema: v.object({}),
      });
    default:
      change satisfies never;
      return panic("Unknown file change");
  }
};
