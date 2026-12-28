import * as v from "valibot";

import {
  VIEW_FILTERS_MAX,
  VIEW_SORTS_MAX,
  type ViewLayoutType as ContractViewLayoutType,
} from "@stll/api-contract";
import { CALCULATION_KINDS } from "@stll/calculations";
import { conditionHasFormula, conditionNodeSchema } from "@stll/conditions";

import {
  manualInputToolSchema,
  scalarPropertyContentSchema,
} from "@/api/db/schema-validators";
import { tConditionNode } from "@/api/lib/conditions/contract";
import { displayNameSchema, resourceIdSchema } from "@/api/lib/custom-schema";
import { logger } from "@/api/lib/observability/logger";
import { PROPERTY_DEPENDENCY_LIMITS } from "@/api/lib/properties/dependency-limits";
import { brandPersistedLegalListId } from "@/api/lib/safe-id-boundaries";

const v1 = v.literal(1);

const viewSortSchema = v.strictObject({
  propertyId: v.pipe(v.string(), v.minLength(1)),
  desc: v.boolean(),
});

export type ViewSort = v.InferOutput<typeof viewSortSchema>;

export const tViewSortSchema = v.strictObject({
  propertyId: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
  desc: v.boolean(),
});

/**
 * A calculation a view shows for one property: the board renders it in every
 * column header, the table under the property's column. Optional, so a view
 * that has never chosen one stores nothing.
 */
const viewCalculationSchema = v.strictObject({
  propertyId: v.pipe(v.string(), v.minLength(1)),
  kind: v.picklist(CALCULATION_KINDS),
});

const tViewCalculationSchema = v.strictObject({
  propertyId: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
  kind: v.picklist([...CALCULATION_KINDS]),
});

/** The language a table view's answers are translated into, as a language tag. */
const answerLanguageSchema = v.pipe(
  v.string(),
  v.regex(/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/u),
  v.maxLength(16),
);

const baseLayoutSchema = {
  // Bounded here as well as at the request boundary: a stored layout is
  // re-parsed on every read, and parseViewLayoutSafe recovers from an
  // oversized list by keeping the leading filters rather than failing the view.
  filters: v.pipe(v.array(conditionNodeSchema), v.maxLength(VIEW_FILTERS_MAX)),
  // Hard ceiling for incoming layouts. Stored rows go through
  // parseStoredViewLayout, which trims an oversized list before this check
  // so a layout written before the cap existed still reads.
  sorts: v.pipe(v.array(viewSortSchema), v.maxLength(VIEW_SORTS_MAX)),
  hiddenProperties: v.array(v.string()),
  // Defaulted at the parse boundary rather than at every read: a view with no
  // calculations has an empty list, not an absent one, so nothing downstream
  // has to decide what a missing field means.
  calculations: v.optional(v.array(viewCalculationSchema), []),
};

export type ViewLayoutBase = v.InferOutput<
  v.ObjectSchema<typeof baseLayoutSchema, "">
>;

const versionedBaseLayoutSchema = {
  version: v1,
  ...baseLayoutSchema,
};

const overviewLayoutSchema = v.strictObject({
  type: v.literal("overview"),
  ...versionedBaseLayoutSchema,
});

const tableLayoutSchema = v.strictObject({
  type: v.literal("table"),
  columnOrder: v.array(v.string()),
  columnPinning: v.array(v.string()),
  ...versionedBaseLayoutSchema,
  groupByPropertyId: v.optional(v.pipe(v.string(), v.minLength(1))),
  answerLanguage: v.optional(answerLanguageSchema),
});

const filesystemLayoutSchema = v.strictObject({
  type: v.literal("filesystem"),
  ...versionedBaseLayoutSchema,
});

const kanbanLayoutSchema = v.strictObject({
  type: v.literal("kanban"),
  ...versionedBaseLayoutSchema,
  groupByPropertyId: v.optional(v.pipe(v.string(), v.minLength(1))),
  subgroupByPropertyId: v.optional(v.pipe(v.string(), v.minLength(1))),
});

const calendarLayoutSchema = v.strictObject({
  type: v.literal("calendar"),
  ...versionedBaseLayoutSchema,
  datePropertyId: v.pipe(v.string(), v.minLength(1)),
  endDatePropertyId: v.optional(v.pipe(v.string(), v.minLength(1))),
  additionalDatePropertyIds: v.optional(
    v.array(v.pipe(v.string(), v.minLength(1))),
  ),
  mode: v.picklist(["month", "week", "year"]),
});

const timelineLayoutSchema = v.strictObject({
  type: v.literal("timeline"),
  ...versionedBaseLayoutSchema,
  startDatePropertyId: v.pipe(v.string(), v.minLength(1)),
  endDatePropertyId: v.pipe(v.string(), v.minLength(1)),
  zoom: v.picklist(["day", "week", "month", "quarter"]),
  groupByPropertyId: v.optional(v.pipe(v.string(), v.minLength(1))),
  showTable: v.boolean(),
});

/** Verification of the matter's documents against one legal list's facts.
 *  `listId` is null until a list is picked. */
const avtLayoutSchema = v.strictObject({
  type: v.literal("avt"),
  ...versionedBaseLayoutSchema,
  listId: v.nullable(
    v.pipe(v.string(), v.uuid(), v.transform(brandPersistedLegalListId)),
  ),
});

/** The matter's inbound mail: its address and the messages filed to it. */
const correspondenceLayoutSchema = v.strictObject({
  type: v.literal("correspondence"),
  ...versionedBaseLayoutSchema,
});

const otherLayouts = [
  overviewLayoutSchema,
  tableLayoutSchema,
  kanbanLayoutSchema,
  calendarLayoutSchema,
  timelineLayoutSchema,
  avtLayoutSchema,
  correspondenceLayoutSchema,
] as const;

export const viewLayoutSchema = v.variant("type", [
  ...otherLayouts,
  filesystemLayoutSchema,
]);

// Until every server can preserve a Files order, only storage can supply it.
// Keep the request and patch contracts closed to it.
const storedLayouts = [
  ...otherLayouts,
  v.strictObject({
    ...filesystemLayoutSchema.entries,
    columnOrder: v.optional(v.array(v.string())),
  }),
] as const;
const storedLayoutSchema = v.variant("type", storedLayouts);
type StoredLayout = v.InferOutput<typeof storedLayoutSchema>;

export type ViewLayout = v.InferOutput<typeof viewLayoutSchema>;
type SchemaViewLayoutType = ViewLayout["type"];

true satisfies Exclude<
  ContractViewLayoutType,
  SchemaViewLayoutType
> extends never
  ? true
  : never;
true satisfies Exclude<
  SchemaViewLayoutType,
  ContractViewLayoutType
> extends never
  ? true
  : never;

const hasFiltersField = (value: unknown): value is { filters: unknown } =>
  typeof value === "object" && value !== null && "filters" in value;

// The database can contain tagged nodes written by a later version. Keep
// each unrecognised root opaque, including the whole group if a child is
// unfamiliar. Untagged legacy rows still follow the pre-AST recovery below.
const unknownFilter = (node: unknown) =>
  typeof node === "object" &&
  node !== null &&
  "type" in node &&
  typeof node.type === "string" &&
  !v.is(conditionNodeSchema, node);

export const unknownFilterCount = (layout: unknown) =>
  hasFiltersField(layout) && Array.isArray(layout.filters)
    ? layout.filters.filter(unknownFilter).length
    : 0;

/** An explicit removal edits the raw list only. Everything else, even a
 * layout field this version cannot read, stays exactly as stored. */
export const withoutUnknownFilters = (locked: ViewLayout): ViewLayout => ({
  ...locked,
  filters: locked.filters.filter((node) => !unknownFilter(node)),
});

/** Only at the database write boundary, after validation and cleanup.
 * Read the originals from the locked row, never from a client or cache. */
export const preserveUnknownFilters = (
  locked: ViewLayout,
  next: ViewLayout,
): ViewLayout => {
  const filters = [...next.filters];
  if (Array.isArray(locked.filters)) {
    for (const [index, node] of locked.filters.entries()) {
      if (unknownFilter(node)) {
        filters.splice(index, 0, node);
      }
    }
  }
  return { ...next, filters };
};

/**
 * Stored filters are validated leniently: any node that does not parse as the
 * canonical condition AST is dropped, so a stray pre-AST row resets to an empty
 * filter instead of failing the whole layout read. New writes are AST nodes and
 * pass through untouched. A `formula` operand is valid in the type system (it
 * exists for template rules) but has no SQL transpilation, so a filter that
 * carries one is dropped rather than silently mismatched.
 */
const withValidFilters = (value: unknown): unknown => {
  if (!hasFiltersField(value)) {
    return value;
  }
  const filters = Array.isArray(value.filters)
    ? value.filters.filter(
        (node) => v.is(conditionNodeSchema, node) && !conditionHasFormula(node),
      )
    : [];
  return { ...value, filters };
};

const hasSortsField = (value: unknown): value is { sorts: unknown } =>
  typeof value === "object" && value !== null && "sorts" in value;

/**
 * Stored layouts written before the sort cap existed can carry more sorts
 * than `VIEW_SORTS_MAX`. Keep the leading sorts (the order the user chose)
 * and report the trim once per layout read, so the residue stays visible
 * until the migration that rewrites those rows has run everywhere.
 */
/** Same normalisation for a persisted filter list over `VIEW_FILTERS_MAX`. */
const withBoundedFilters = (value: unknown): unknown => {
  if (!hasFiltersField(value) || !Array.isArray(value.filters)) {
    return value;
  }
  if (value.filters.length <= VIEW_FILTERS_MAX) {
    return value;
  }
  logger.warn("views.layout.filters_truncated", {
    filter_count: value.filters.length,
    filter_limit: VIEW_FILTERS_MAX,
  });
  return { ...value, filters: value.filters.slice(0, VIEW_FILTERS_MAX) };
};

const withBoundedSorts = (value: unknown): unknown => {
  if (!hasSortsField(value) || !Array.isArray(value.sorts)) {
    return value;
  }
  if (value.sorts.length <= VIEW_SORTS_MAX) {
    return value;
  }
  logger.warn("views.layout.sorts_truncated", {
    sort_count: value.sorts.length,
    sort_limit: VIEW_SORTS_MAX,
  });
  return { ...value, sorts: value.sorts.slice(0, VIEW_SORTS_MAX) };
};

/**
 * Strict parse for a layout arriving in a request body: an oversized sort
 * list is a client error, never silently shortened.
 */
export const parseViewLayout = (value: unknown): ViewLayout =>
  v.parse(viewLayoutSchema, withValidFilters(value));

/**
 * Parse a layout read back from the database. A persisted sort list over the cap is normalised
 * rather than rejected: a row that was valid when written must stay readable.
 */
export const parseStoredViewLayout = (value: unknown): StoredLayout =>
  v.parse(
    storedLayoutSchema,
    withBoundedSorts(withBoundedFilters(withValidFilters(value))),
  );

// A display read can ignore a field from a later version. Keep updates
// strict so a writer that cannot interpret that field never erases it.
const knownFields = (value: unknown, fields: object) =>
  typeof value === "object" && value !== null
    ? Object.fromEntries(
        Object.entries(value).filter(([key]) => Object.hasOwn(fields, key)),
      )
    : value;

const knownLayoutFields = (value: unknown): unknown => {
  if (typeof value !== "object" || value === null || !("type" in value)) {
    return value;
  }
  const schema = storedLayouts.find(
    (layout) => layout.entries.type.literal === value.type,
  );
  if (!schema) {
    return value;
  }
  const known = knownFields(value, schema.entries);
  if (typeof known !== "object" || known === null) {
    return known;
  }
  if ("sorts" in known && Array.isArray(known.sorts)) {
    known.sorts = known.sorts.map((sort: unknown) =>
      knownFields(sort, viewSortSchema.entries),
    );
  }
  if ("calculations" in known && Array.isArray(known.calculations)) {
    known.calculations = known.calculations.map((item: unknown) =>
      knownFields(item, viewCalculationSchema.entries),
    );
  }
  return known;
};

// Try the known fields before discarding filters or falling back to Files.
export const parseViewLayoutSafe = (value: unknown): StoredLayout => {
  const bounded = withBoundedSorts(withBoundedFilters(withValidFilters(value)));
  const direct = v.safeParse(storedLayoutSchema, bounded);
  if (direct.success) {
    return direct.output;
  }

  const known = knownLayoutFields(bounded);
  const recovered = v.safeParse(storedLayoutSchema, known);

  if (recovered.success) {
    return recovered.output;
  }

  if (typeof known === "object" && known !== null) {
    const sanitized = v.safeParse(storedLayoutSchema, {
      ...known,
      filters: [],
      sorts: [],
    });
    if (sanitized.success) {
      return sanitized.output;
    }
  }

  return {
    type: "filesystem",
    version: 1,
    filters: [],
    sorts: [],
    hiddenProperties: [],
    calculations: [],
  };
};

const tBaseLayoutSchema = {
  filters: v.pipe(v.array(tConditionNode), v.maxLength(VIEW_FILTERS_MAX)),
  sorts: v.pipe(v.array(tViewSortSchema), v.maxLength(VIEW_SORTS_MAX)),
  hiddenProperties: v.pipe(
    v.array(v.pipe(v.string(), v.maxLength(128))),
    v.maxLength(500),
  ),
  calculations: v.optional(
    v.pipe(v.array(tViewCalculationSchema), v.maxLength(500)),
  ),
};

const tVersionedBaseLayoutSchema = {
  version: v.literal(1),
  ...tBaseLayoutSchema,
};

/**
 * A layout as a request carries it. Handlers read it through
 * `parseViewLayout`, which applies the stored schema's defaults and brands,
 * so the route contract states what a client sends rather than `ViewLayout`.
 */
export const tViewLayoutSchema = v.union([
  v.strictObject({
    type: v.literal("overview"),
    ...tVersionedBaseLayoutSchema,
  }),
  v.strictObject({
    type: v.literal("table"),
    columnOrder: v.pipe(
      v.array(v.pipe(v.string(), v.maxLength(128))),
      v.maxLength(500),
    ),
    columnPinning: v.pipe(
      v.array(v.pipe(v.string(), v.maxLength(128))),
      v.maxLength(500),
    ),
    ...tVersionedBaseLayoutSchema,
    groupByPropertyId: v.optional(
      v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
    ),
    answerLanguage: v.optional(answerLanguageSchema),
  }),
  v.strictObject({
    type: v.literal("filesystem"),
    ...tVersionedBaseLayoutSchema,
  }),
  v.strictObject({
    type: v.literal("kanban"),
    ...tVersionedBaseLayoutSchema,
    groupByPropertyId: v.optional(
      v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
    ),
    subgroupByPropertyId: v.optional(
      v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
    ),
  }),
  v.strictObject({
    type: v.literal("calendar"),
    ...tVersionedBaseLayoutSchema,
    datePropertyId: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
    endDatePropertyId: v.optional(
      v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
    ),
    additionalDatePropertyIds: v.optional(
      v.pipe(
        v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(128))),
        v.maxLength(100),
      ),
    ),
    mode: v.picklist(["month", "week", "year"]),
  }),
  v.strictObject({
    type: v.literal("timeline"),
    ...tVersionedBaseLayoutSchema,
    startDatePropertyId: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
    endDatePropertyId: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
    zoom: v.picklist(["day", "week", "month", "quarter"]),
    groupByPropertyId: v.optional(
      v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
    ),
    showTable: v.boolean(),
  }),
  v.strictObject({
    type: v.literal("avt"),
    ...tVersionedBaseLayoutSchema,
    listId: v.union([resourceIdSchema("legalList"), v.null()]),
  }),
  v.strictObject({
    type: v.literal("correspondence"),
    ...tVersionedBaseLayoutSchema,
  }),
]);

const tPropertyIdSchema = v.pipe(v.string(), v.minLength(1), v.maxLength(128));

const tPropertyIdsSchema = v.pipe(
  v.array(v.pipe(v.string(), v.maxLength(128))),
  v.maxLength(500),
);

const tBaseLayoutPatchSchema = {
  version: v.exactOptional(v.literal(1)),
  filters: v.exactOptional(tBaseLayoutSchema.filters),
  sorts: v.exactOptional(tBaseLayoutSchema.sorts),
  hiddenProperties: v.exactOptional(tBaseLayoutSchema.hiddenProperties),
  calculations: v.exactOptional(tBaseLayoutSchema.calculations.wrapped),
};

/**
 * The parts of a layout one update sets. A part left out keeps its stored
 * value, so updates of different parts by two people both stay; `null` clears
 * a part a layout can be without.
 */
const tViewLayoutPatchSchema = v.union([
  v.strictObject({ type: v.literal("overview"), ...tBaseLayoutPatchSchema }),
  v.strictObject({
    type: v.literal("table"),
    ...tBaseLayoutPatchSchema,
    columnOrder: v.exactOptional(tPropertyIdsSchema),
    columnPinning: v.exactOptional(tPropertyIdsSchema),
    groupByPropertyId: v.exactOptional(v.nullable(tPropertyIdSchema)),
    answerLanguage: v.exactOptional(v.nullable(answerLanguageSchema)),
  }),
  v.strictObject({ type: v.literal("filesystem"), ...tBaseLayoutPatchSchema }),
  v.strictObject({
    type: v.literal("kanban"),
    ...tBaseLayoutPatchSchema,
    groupByPropertyId: v.exactOptional(v.nullable(tPropertyIdSchema)),
    subgroupByPropertyId: v.exactOptional(v.nullable(tPropertyIdSchema)),
  }),
  v.strictObject({
    type: v.literal("calendar"),
    ...tBaseLayoutPatchSchema,
    datePropertyId: v.exactOptional(tPropertyIdSchema),
    endDatePropertyId: v.exactOptional(v.nullable(tPropertyIdSchema)),
    additionalDatePropertyIds: v.exactOptional(
      v.nullable(v.pipe(v.array(tPropertyIdSchema), v.maxLength(100))),
    ),
    mode: v.exactOptional(v.picklist(["month", "week", "year"])),
  }),
  v.strictObject({
    type: v.literal("timeline"),
    ...tBaseLayoutPatchSchema,
    startDatePropertyId: v.exactOptional(tPropertyIdSchema),
    endDatePropertyId: v.exactOptional(tPropertyIdSchema),
    zoom: v.exactOptional(v.picklist(["day", "week", "month", "quarter"])),
    groupByPropertyId: v.exactOptional(v.nullable(tPropertyIdSchema)),
    showTable: v.exactOptional(v.boolean()),
  }),
  v.strictObject({
    type: v.literal("avt"),
    ...tBaseLayoutPatchSchema,
    listId: v.exactOptional(v.nullable(resourceIdSchema("legalList"))),
  }),
  v.strictObject({
    type: v.literal("correspondence"),
    ...tBaseLayoutPatchSchema,
  }),
]);

type ViewLayoutPatch = v.InferOutput<typeof tViewLayoutPatchSchema>;

type PartsByType<Layout extends { type: string }> = {
  [Type in Layout["type"]]: keyof Extract<Layout, { type: Type }>;
};

// Every part of every layout can be patched.
true satisfies PartsByType<ViewLayout> extends PartsByType<ViewLayoutPatch>
  ? true
  : never;

type OptionalPart<Layout> = Layout extends unknown
  ? {
      [Part in keyof Layout]-?: undefined extends Layout[Part] ? Part : never;
    }[keyof Layout]
  : never;

/** The parts a layout can be without, which a patch clears with `null`. */
const CLEARABLE_LAYOUT_PARTS = [
  "groupByPropertyId",
  "subgroupByPropertyId",
  "answerLanguage",
  "endDatePropertyId",
  "additionalDatePropertyIds",
] as const satisfies readonly OptionalPart<ViewLayout>[];

true satisfies Exclude<
  OptionalPart<ViewLayout>,
  (typeof CLEARABLE_LAYOUT_PARTS)[number]
> extends never
  ? true
  : never;

const CLEARABLE_LAYOUT_PART_NAMES: ReadonlySet<string> = new Set(
  CLEARABLE_LAYOUT_PARTS,
);

/** The stored layout with a patch for the same layout type applied. */
export const applyViewLayoutPatch = (
  stored: StoredLayout,
  patch: ViewLayoutPatch,
): StoredLayout =>
  v.parse(
    storedLayoutSchema,
    withValidFilters(
      Object.fromEntries(
        Object.entries({ ...stored, ...patch }).filter(
          ([part, value]) =>
            value !== null || !CLEARABLE_LAYOUT_PART_NAMES.has(part),
        ),
      ),
    ),
  );

const tViewTemplatePropertyToolSchema = v.union([
  v.object({
    version: v.literal(1),
    type: v.literal("ai-model"),
    prompt: v.pipe(v.string(), v.maxLength(1000)),
  }),
  manualInputToolSchema,
]);

export const tViewTemplatePropertySchema = v.strictObject({
  version: v.literal(1),
  sourceId: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
  name: displayNameSchema(),
  content: scalarPropertyContentSchema,
  tool: tViewTemplatePropertyToolSchema,
  role: v.optional(v.union([v.literal("document-type-classifier"), v.null()])),
  createIfMissing: v.boolean(),
  dependencies: v.optional(
    v.pipe(
      v.array(
        v.strictObject({
          dependsOnSourceId: v.pipe(
            v.string(),
            v.minLength(1),
            v.maxLength(128),
          ),
          condition: v.union([tConditionNode, v.null()]),
        }),
      ),
      v.maxLength(PROPERTY_DEPENDENCY_LIMITS.perProperty),
    ),
  ),
});

export type ViewTemplateProperty = v.InferOutput<
  typeof tViewTemplatePropertySchema
>;

const workspaceViewNameSchema = displayNameSchema({ allowEmpty: true });

export const tCreateViewInputSchema = v.strictObject({
  id: resourceIdSchema("workspaceView"),
  name: workspaceViewNameSchema,
  layout: tViewLayoutSchema,
  templateProperties: v.optional(
    v.pipe(v.array(tViewTemplatePropertySchema), v.maxLength(500)),
  ),
});

export const tUpdateViewBodySchema = v.pipe(
  v.strictObject({
    removeUnknownFilters: v.exactOptional(v.literal(true)),
    name: v.optional(workspaceViewNameSchema),
    layout: v.optional(tViewLayoutPatchSchema),
    templateProperties: v.optional(
      v.pipe(v.array(tViewTemplatePropertySchema), v.maxLength(500)),
    ),
  }),
  v.check(
    (body) =>
      body.removeUnknownFilters !== true ||
      (body.layout === undefined &&
        body.name === undefined &&
        body.templateProperties === undefined),
  ),
);
