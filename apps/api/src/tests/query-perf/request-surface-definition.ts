import { panic } from "better-result";

import type { ReadBudgetId } from "@/api/lib/db/read-budgets";

/**
 * How the request work harness exercises one input of a public read surface.
 *
 * - `membership`: a filter. `hit` is held in the requested scope by a row a
 *   public surface may serve; `elsewhere` is held only by rows the scope
 *   rejects (another country, an unpublished or redacted row, a withheld
 *   source); `absent` is held by no row. A `LIMIT 1` existence probe is
 *   unbounded exactly on the last two, so they are the cases that bite.
 *   `rare`, when given, is held in the requested scope by a few servable rows
 *   among many servable rows holding other values: a walk that tests the
 *   filter row by row reads all of those before it finds them.
 * - `membershipList`: a list of filter values, at length one (a held value)
 *   and at the schema's maximum three times: every value held, every value
 *   held only elsewhere, and every value held nowhere.
 * - `cardinality`: any other list, at length one and at the schema maximum.
 *
 * A list's maximum reads no more pages than its length-one case unless
 * `scales` says why it may.
 * - `values`: any other input; each value is measured.
 */
export type DimensionCase<Value> =
  | {
      type: "membership";
      hit: Value;
      elsewhere: Value;
      absent: Value;
      rare?: Value;
    }
  | {
      type: "membershipList";
      one: Value;
      max: Value;
      maxElsewhere: Value;
      maxAbsent: Value;
      scales?: { reason: string };
    }
  | {
      type: "cardinality";
      one: Value;
      max: Value;
      scales?: { reason: string };
    }
  | { type: "values"; values: readonly [Value, ...Value[]] };

/**
 * One case per input key, required for every key of the surface's input, so
 * a new input fails to compile until it says how it is exercised.
 */
export type DimensionCases<Input> = {
  [Key in keyof Input]-?: DimensionCase<Exclude<Input[Key], undefined>>;
};

/** Which named value of a dimension case a measured request carries. */
export type DimensionCaseName =
  | "hit"
  | "elsewhere"
  | "absent"
  | "rare"
  | "one"
  | "max"
  | "max elsewhere"
  | "max absent"
  | `value ${number}`;

/** The cases of a list that hold it at its maximum length. */
export const MAXIMUM_LIST_CASES: ReadonlySet<DimensionCaseName> = new Set([
  "max",
  "max elsewhere",
  "max absent",
]);

export const dimensionCaseValues = <Value>(
  dimension: DimensionCase<Value>,
): readonly { name: DimensionCaseName; value: Value }[] => {
  switch (dimension.type) {
    case "membership":
      return [
        { name: "hit", value: dimension.hit },
        { name: "elsewhere", value: dimension.elsewhere },
        { name: "absent", value: dimension.absent },
        ...(dimension.rare === undefined
          ? []
          : [{ name: "rare" as const, value: dimension.rare }]),
      ];
    case "membershipList":
      return [
        { name: "one", value: dimension.one },
        { name: "max", value: dimension.max },
        { name: "max elsewhere", value: dimension.maxElsewhere },
        { name: "max absent", value: dimension.maxAbsent },
      ];
    case "cardinality":
      return [
        { name: "one", value: dimension.one },
        { name: "max", value: dimension.max },
      ];
    case "values":
      return dimension.values.map((value, index) => ({
        name: `value ${index}`,
        value,
      }));
    default:
      dimension satisfies never;
      return panic("Unknown dimension case", dimension);
  }
};

/**
 * The surfaces the request work gate measures, as the read-scaling censuses
 * name them: their coverage there is this measurement.
 */
export const MEASURED_REQUEST_SURFACES = {
  routes: [
    "GET /v1/case/decisions",
    "POST /v1/case/decisions/search",
    "GET /v1/case/browse/calendar",
    "GET /v1/case/browse/courts",
    "GET /v1/case/decisions/latest",
    "POST /v1/case/decisions/search/facets",
  ],
  mcpTools: ["search_case_law", "preview_case_law_results"],
} as const;

/** A measured request surface: a mounted route or a curated MCP tool. */
export type RequestSurfaceId =
  | (typeof MEASURED_REQUEST_SURFACES.routes)[number]
  | `mcp:${(typeof MEASURED_REQUEST_SURFACES.mcpTools)[number]}`;

/** The id of every declared surface, for the measured registry to equal. */
export const requestSurfaceIds = (): RequestSurfaceId[] => [
  ...MEASURED_REQUEST_SURFACES.routes,
  ...MEASURED_REQUEST_SURFACES.mcpTools.map(
    (name): RequestSurfaceId => `mcp:${name}`,
  ),
];

export type RequestSurfaceBudgetId = Extract<ReadBudgetId, `request.${string}`>;
