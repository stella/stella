import { panic } from "better-result";

import { compareCodeUnit } from "@stll/collation";

import { isRecord, isUnknownArray } from "@/api/lib/type-guards";

import { PLAN_GUARD_TABLES } from "../../db/plan-guard-tables";

type PlanNode = Record<string, unknown>;

export type IndexedAccessPath = {
  relation: string;
  accessKind: "index" | "index-only" | "bitmap";
  branches: readonly {
    indexName: string;
    indexCondition: string | null;
  }[];
  combinator: "single" | "and" | "or";
  recheckCondition: string | null;
  actualLoops: number | null;
  actualRows: number | null;
  /** The scan node that reads the relation, for per-occurrence accounting. */
  node: PlanNode;
};

type IndexedAccessPathOptions = {
  /** Reserve this for covering-index proofs that also verify heap fetches. */
  accessKind?: IndexedAccessPath["accessKind"];
};

/** Build synthetic scan inputs without duplicating PostgreSQL node literals. */
export const indexedScanNodeType = (
  accessKind: IndexedAccessPath["accessKind"],
): string => {
  switch (accessKind) {
    case "index":
      return "Index Scan";
    case "index-only":
      return "Index Only Scan";
    case "bitmap":
      return "Bitmap Heap Scan";
    default: {
      const exhaustive: never = accessKind;
      return exhaustive;
    }
  }
};

export type ScanOccurrence = {
  position: string;
  alias: string | null;
  relation: string;
  nodeType: string;
  index: string | null;
  indexCond: string | null;
  filter: string | null;
  rows: number | null;
  /** A Limit stops this scan early; see `childLimitBound` for what counts. */
  limitAbove: boolean;
  /** The tightest bounding Limit's estimated rows, when it has one. */
  limitRows: number | null;
  /**
   * The scan sits under a SubPlan, an InitPlan or a join's inner side, which
   * the executor may run again: a Limit there bounds one run, not the read.
   */
  rerun: boolean;
  subplans: readonly {
    position: string;
    name: string | null;
    relations: readonly string[];
  }[];
};

export type AccessPath = Pick<
  ScanOccurrence,
  "relation" | "nodeType" | "index"
> &
  (
    | { position: string; alias?: never; occurrence?: never }
    | { alias: string; position?: never; occurrence?: never }
    | { occurrence: number; position?: never; alias?: never }
  );

export type HeapFetchMitigation =
  | { type: "batched"; pageSize: number }
  | { type: "snapshot"; relation: string }
  | { type: "heapFetchBudget"; rows: number; reason: string };

/**
 * A dated exception for one exact covering scan, while a rework is pending.
 * It fails once it expires, and once the plan no longer has that risky scan.
 */
export type HeapFetchException = {
  scan: Pick<ScanOccurrence, "position" | "relation" | "nodeType"> & {
    index: string;
  };
  reason: string;
  rework: string;
  /** Last day the exception holds, as YYYY-MM-DD (UTC). */
  expiresOn: string;
};

const guardedTables = new Set<string>(PLAN_GUARD_TABLES);

const field = (node: PlanNode, name: string): string | null => {
  const value = node[name];
  return typeof value === "string" ? value : null;
};

const childPlans = (node: PlanNode): readonly PlanNode[] => {
  const plans = node["Plans"];
  if (plans === undefined) {
    return [];
  }
  if (!isUnknownArray(plans) || !plans.every(isRecord)) {
    return panic("EXPLAIN plan has malformed children");
  }
  return plans;
};

const descendants = (node: PlanNode): PlanNode[] => {
  const found: PlanNode[] = [];
  for (const child of childPlans(node)) {
    found.push(child, ...descendants(child));
  }
  return found;
};

const INDEX_DESCENT_NODE_TYPES = new Set([
  "Index Scan",
  "Index Only Scan",
  "Bitmap Index Scan",
]);

/**
 * How many times an executed plan descended an index: every index scan node,
 * once per loop it actually ran. Each descent reads the index's levels, so
 * an index one level deeper costs each descent one page.
 */
export const indexDescents = (root: PlanNode): number => {
  let descents = 0;
  for (const node of [root, ...descendants(root)]) {
    if (!INDEX_DESCENT_NODE_TYPES.has(field(node, "Node Type") ?? "")) {
      continue;
    }
    const loops = node["Actual Loops"];
    descents +=
      typeof loops === "number"
        ? loops
        : panic("An executed index scan has no actual loops");
  }
  return descents;
};

const attachedDescendants = (node: PlanNode): PlanNode[] => {
  const found: PlanNode[] = [];
  for (const child of childPlans(node)) {
    const relationship = field(child, "Parent Relationship");
    if (relationship === "SubPlan" || relationship === "InitPlan") {
      continue;
    }
    found.push(child, ...attachedDescendants(child));
  }
  return found;
};

const numberField = (node: PlanNode, name: string): number | null => {
  const value = node[name];
  return typeof value === "number" ? value : null;
};

/**
 * Normalize every indexed access to a relation. Bitmap index descendants are
 * attributed to their heap scan, including descendants of BitmapAnd/BitmapOr.
 */
export const indexedAccessPaths = (
  root: PlanNode,
  relation: string,
  options: IndexedAccessPathOptions = {},
): IndexedAccessPath[] => {
  const paths: IndexedAccessPath[] = [];
  const visit = (node: PlanNode) => {
    const nodeType = field(node, "Node Type");
    const nodeRelation = field(node, "Relation Name");
    let path: IndexedAccessPath | null = null;
    if (
      nodeRelation === relation &&
      (nodeType === "Index Scan" || nodeType === "Index Only Scan")
    ) {
      path = {
        relation,
        accessKind: nodeType === "Index Only Scan" ? "index-only" : "index",
        branches: [
          {
            indexName:
              field(node, "Index Name") ??
              panic("Indexed scan is missing its index name"),
            indexCondition: field(node, "Index Cond"),
          },
        ],
        combinator: "single",
        recheckCondition: null,
        actualLoops: numberField(node, "Actual Loops"),
        actualRows: numberField(node, "Actual Rows"),
        node,
      };
    } else if (nodeRelation === relation && nodeType === "Bitmap Heap Scan") {
      const indexes = attachedDescendants(node).filter(
        (candidate) => field(candidate, "Node Type") === "Bitmap Index Scan",
      );
      if (indexes.length > 0) {
        const bitmapNodeTypes = attachedDescendants(node).map((candidate) =>
          field(candidate, "Node Type"),
        );
        let combinator: IndexedAccessPath["combinator"] = "single";
        if (bitmapNodeTypes.includes("BitmapOr")) {
          combinator = "or";
        } else if (bitmapNodeTypes.includes("BitmapAnd")) {
          combinator = "and";
        }
        path = {
          relation,
          accessKind: "bitmap",
          branches: indexes.map((candidate) => ({
            indexName:
              field(candidate, "Index Name") ??
              panic("Bitmap index scan is missing its index name"),
            indexCondition: field(candidate, "Index Cond"),
          })),
          combinator,
          recheckCondition: field(node, "Recheck Cond"),
          actualLoops: numberField(node, "Actual Loops"),
          actualRows: numberField(node, "Actual Rows"),
          node,
        };
      }
    }
    if (path !== null && options.accessKind === undefined) {
      paths.push(path);
    } else if (path !== null && path.accessKind === options.accessKind) {
      paths.push(path);
    }
    for (const child of childPlans(node)) {
      visit(child);
    }
  };
  visit(root);
  return paths;
};

const subplansOf = (node: PlanNode, position: string) => {
  const found: ScanOccurrence["subplans"][number][] = [];
  const visit = (parent: PlanNode, path: string) => {
    for (const [index, child] of childPlans(parent).entries()) {
      const childPosition = `${path}/${index}`;
      if (field(child, "Parent Relationship") === "SubPlan") {
        const relations = [child, ...descendants(child)].flatMap((candidate) =>
          [
            field(candidate, "Relation Name"),
            field(candidate, "Alias"),
            field(candidate, "Function Name"),
          ].filter((value): value is string => value !== null),
        );
        found.push({
          position: childPosition,
          name: field(child, "Subplan Name"),
          relations,
        });
      }
      visit(child, childPosition);
    }
  };
  visit(node, position);
  return found;
};

const indexDetails = (node: PlanNode) => {
  const candidates =
    field(node, "Node Type") === "Bitmap Heap Scan"
      ? attachedDescendants(node).filter(
          (candidate) => field(candidate, "Node Type") === "Bitmap Index Scan",
        )
      : [node];
  const indexNodes = candidates.filter((candidate) => {
    const nodeType = field(candidate, "Node Type");
    return (
      nodeType === "Index Scan" ||
      nodeType === "Index Only Scan" ||
      nodeType === "Bitmap Index Scan"
    );
  });
  return {
    index:
      indexNodes
        .flatMap((candidate) => {
          const name = field(candidate, "Index Name");
          return name === null ? [] : [name];
        })
        .join(", ") || null,
    indexCond:
      indexNodes
        .flatMap((candidate) => {
          const condition = field(candidate, "Index Cond");
          return condition === null ? [] : [condition];
        })
        .join(" AND ") || null,
  };
};

/** Decode Drizzle/PGlite's single JSON EXPLAIN row; malformed plans fail closed. */
/**
 * The text-plan header of a plain index scan in one direction. Ordered page
 * walks need it: only an index scan returns rows in index order, so a bitmap
 * path cannot stop after one page.
 */
export const orderedIndexScanHeader = (direction: "forward" | "backward") =>
  direction === "forward" ? "Index Scan" : "Index Scan Backward";

/**
 * Whether the relation is read through the named index in index order: a
 * plain or index-only scan. A bitmap path reads the same index but returns
 * rows in heap order, so it never proves an ordered page walk.
 */
export const orderedIndexAccess = (
  root: PlanNode,
  relation: string,
  indexName: string,
) =>
  indexedAccessPaths(root, relation).some(
    ({ accessKind, branches }) =>
      accessKind !== "bitmap" &&
      branches.some((branch) => branch.indexName === indexName),
  );

export const explainRoot = (explained: unknown): PlanNode => {
  const rows = isRecord(explained) ? explained["rows"] : explained;
  if (!isUnknownArray(rows) || rows.length !== 1) {
    return panic("EXPLAIN did not return one JSON plan row");
  }
  const row = rows[0];
  const documents = isRecord(row) ? row["QUERY PLAN"] : undefined;
  if (!isUnknownArray(documents) || documents.length !== 1) {
    return panic("EXPLAIN row has no single JSON plan");
  }
  const document = documents[0];
  if (!isRecord(document) || !isRecord(document["Plan"])) {
    return panic("EXPLAIN JSON has no root plan");
  }
  return document["Plan"];
};

/** `null`: nothing stops the node early. `rows: null`: a Limit without an estimate. */
type LimitBound = { rows: number | null } | null;

const tighterBound = (bound: LimitBound, node: PlanNode): LimitBound => {
  const planRows = node["Plan Rows"];
  const rows = typeof planRows === "number" ? planRows : null;
  const boundRows = bound?.rows ?? null;
  if (boundRows === null) {
    return { rows };
  }
  return { rows: rows === null ? boundRows : Math.min(boundRows, rows) };
};

/**
 * Only nodes that emit at least one row per input row, and pull input lazily,
 * pass an enclosing Limit to a child. Everything else counts as blocking:
 * aggregates, sorts, hashes, materialization, windowing, set operations,
 * Unique, ProjectSet (an empty set drops its input row), merge joins, and
 * the inner side of any join, which reruns per outer row. SubPlans and
 * InitPlans run separately, so an outer Limit bounds how often they run,
 * never what they read. A Filter discards rows it has already read, so a
 * node with one bounds nothing below it; EXPLAIN only estimates how many.
 */
const childLimitBound = (
  node: PlanNode,
  child: PlanNode,
  bound: LimitBound,
): LimitBound => {
  const relationship = field(child, "Parent Relationship");
  if (relationship === "SubPlan" || relationship === "InitPlan") {
    return null;
  }
  const nodeType = field(node, "Node Type");
  if (nodeType === "Limit") {
    return tighterBound(bound, node);
  }
  if (nodeType === null || bound === null || field(node, "Filter") !== null) {
    return null;
  }
  switch (nodeType) {
    case "Result":
    case "Subquery Scan":
    case "Append":
    case "Merge Append":
    case "Gather":
    case "Gather Merge":
      return bound;
    case "Nested Loop":
    case "Hash Join":
      // A left join keeps every outer row, so the outer side streams to the Limit.
      return field(node, "Join Type") === "Left" && relationship === "Outer"
        ? bound
        : null;
    default:
      return null;
  }
};

/** Each physical relation scan keeps its structural path, including UNION arms. */
export const scanOccurrences = (root: PlanNode): ScanOccurrence[] => {
  const scans: ScanOccurrence[] = [];
  const visit = (
    node: PlanNode,
    position: string,
    bound: LimitBound,
    rerun: boolean,
  ) => {
    const relation = field(node, "Relation Name");
    const nodeType = field(node, "Node Type");
    const filter = field(node, "Filter");
    if (relation !== null && nodeType?.includes("Scan")) {
      const { index, indexCond } = indexDetails(node);
      const rows = node["Plan Rows"];
      // A filtered scan reads past the rows the Limit counts.
      const scanBound = filter === null ? bound : null;
      scans.push({
        position,
        alias: field(node, "Alias"),
        relation,
        nodeType,
        index,
        indexCond,
        filter,
        rows: typeof rows === "number" ? rows : null,
        limitAbove: scanBound !== null,
        limitRows: scanBound?.rows ?? null,
        rerun,
        subplans: subplansOf(node, position),
      });
    }
    for (const [index, child] of childPlans(node).entries()) {
      const relationship = field(child, "Parent Relationship");
      visit(
        child,
        `${position}/${index}`,
        childLimitBound(node, child, bound),
        rerun ||
          relationship === "SubPlan" ||
          relationship === "InitPlan" ||
          relationship === "Inner",
      );
    }
  };
  visit(root, "root", null, false);
  return scans;
};

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/u;

const exceptionViolations = (
  riskyScans: readonly ScanOccurrence[],
  exceptions: readonly HeapFetchException[],
  today: Date,
): { violations: string[]; excepted: Set<ScanOccurrence> } => {
  const violations: string[] = [];
  const excepted = new Set<ScanOccurrence>();
  const todayIso = today.toISOString().slice(0, 10);
  for (const exception of exceptions) {
    const { scan, reason, rework, expiresOn } = exception;
    const label = `heap-fetch exception for ${scan.position} on ${scan.relation}`;
    if (
      reason.trim().length === 0 ||
      rework.trim().length === 0 ||
      !ISO_DATE.test(expiresOn) ||
      Number.isNaN(Date.parse(expiresOn))
    ) {
      violations.push(`${label} needs a reason, a rework and an expiry date`);
      continue;
    }
    if (todayIso > expiresOn) {
      violations.push(`${label} expired on ${expiresOn}: ${rework}`);
    }
    const match = riskyScans.find(
      (candidate) =>
        candidate.position === scan.position &&
        candidate.relation === scan.relation &&
        candidate.nodeType === scan.nodeType &&
        candidate.index === scan.index,
    );
    if (match === undefined) {
      violations.push(
        `${label} is stale: the plan has no such risky ${scan.nodeType}/${scan.index}; remove it`,
      );
    } else if (excepted.has(match)) {
      violations.push(`${label} is declared twice`);
    } else {
      excepted.add(match);
    }
  }
  return { violations, excepted };
};

const mitigationViolations = (
  scans: readonly ScanOccurrence[],
  coveringScans: readonly ScanOccurrence[],
  mitigation: HeapFetchMitigation | undefined,
): string[] => {
  const riskyScans = coveringScans.filter(({ limitAbove }) => !limitAbove);
  if (mitigation === undefined) {
    return riskyScans.map(
      ({ position, relation }) =>
        `${position}: heap-fetch risk on ${relation}: declare one mitigation`,
    );
  }
  switch (mitigation.type) {
    case "batched": {
      const { pageSize } = mitigation;
      if (!Number.isSafeInteger(pageSize) || pageSize <= 0) {
        return ["batched heap-fetch mitigation needs a positive page size"];
      }
      // The declared page size only counts when the observed plan enforces it.
      return coveringScans.flatMap(({ position, relation, limitRows }) => {
        if (limitRows === null) {
          return [
            `${position}: batched mitigation but no observed LIMIT bounds ${relation}`,
          ];
        }
        return limitRows > pageSize
          ? [
              `${position}: LIMIT of ${String(limitRows)} rows exceeds the batched page size ${String(pageSize)} on ${relation}`,
            ]
          : [];
      });
    }
    case "snapshot":
      if (!scans.some(({ relation }) => relation === mitigation.relation)) {
        return [
          `snapshot heap-fetch mitigation does not read ${mitigation.relation}`,
        ];
      }
      return riskyScans.map(
        ({ position, relation }) =>
          `${position}: snapshot mitigation does not cover ${relation}`,
      );
    case "heapFetchBudget":
      return Number.isFinite(mitigation.rows) &&
        mitigation.rows >= 0 &&
        mitigation.reason.trim().length > 0
        ? []
        : ["heap-fetch budget needs a nonnegative number and a reason"];
    default:
      mitigation satisfies never;
      return panic("Unhandled heap-fetch mitigation");
  }
};

/** Unbounded covering scans can visit heap pages when visibility bits are clear. */
export const heapFetchRiskViolations = (
  scans: readonly ScanOccurrence[],
  scanClass: "point" | "page" | "aggregate",
  mitigation?: HeapFetchMitigation,
  exceptions: readonly HeapFetchException[] = [],
  today: Date = new Date(),
): string[] => {
  const guardedCovering = scans.filter(
    ({ relation, nodeType }) =>
      guardedTables.has(relation) &&
      nodeType === "Index Only Scan" &&
      scanClass !== "point",
  );
  const exceptionResult = exceptionViolations(
    guardedCovering.filter(({ limitAbove }) => !limitAbove),
    exceptions,
    today,
  );
  const coveringScans = guardedCovering.filter(
    (scan) => !exceptionResult.excepted.has(scan),
  );
  return [
    ...exceptionResult.violations,
    ...mitigationViolations(scans, coveringScans, mitigation),
  ];
};

/**
 * A condition's conjuncts, read alike however a plan or the catalog prints
 * them: without table qualifiers, parentheses or spacing, in sorted order.
 */
const conjunctsOf = (condition: string): string[] =>
  condition
    .replaceAll(/\b[a-z_][a-z0-9_]*\.(?=[a-z_"])/gu, "")
    .split(/\s+AND\s+/u)
    .map((conjunct) => conjunct.replaceAll(/[()\s]/gu, ""))
    .toSorted(compareCodeUnit);

const sameConjuncts = (left: string, right: string): boolean => {
  const [a, b] = [conjunctsOf(left), conjunctsOf(right)];
  return a.length === b.length && a.every((conjunct, at) => conjunct === b[at]);
};

/** A `LIMIT` and the argument it takes, as the statement spells it. */
const LIMIT_ARGUMENT = /\bLIMIT\b\s*([^\s)]+)/giu;

/**
 * Where a walk's statement reads past one page, by its text: the plan
 * cannot show it. EXPLAIN's Limit rows exclude an OFFSET's skipped rows, and
 * its estimate caps a LIMIT at the rows the planner expects; the statement
 * states both exactly. Every LIMIT must be a literal within `pageSize`, and
 * OFFSET or FETCH appear nowhere, even in a comment, so a statement this
 * cannot read is refused.
 */
const walkStatementViolations = (
  read: string,
  statement: string,
  pageSize: number,
): string[] => [
  ...(/\bOFFSET\b/iu.test(statement)
    ? [`${read} skips rows with OFFSET, which a page walk never reads past`]
    : []),
  ...(/\bFETCH\b/iu.test(statement)
    ? [`${read} limits with FETCH; state the page with LIMIT`]
    : []),
  ...statement
    .matchAll(LIMIT_ARGUMENT)
    .toArray()
    .flatMap(([, argument = ""]) =>
      /^\d+$/u.test(argument) && Number(argument) <= pageSize
        ? []
        : [`${read} reads LIMIT ${argument}, above its page of ${pageSize}`],
    ),
];

/**
 * Where a pending-row walk's read of `tableName` leaves its page index or
 * walks it whole. A scan of the page index with no index condition walks
 * it whole unless it stops early, or the index holds only the owed rows
 * (`partialPredicate`, a partial index whose every entry the scan takes; a
 * locking read keeps that predicate as its filter for the recheck, and any
 * other filter passes rows over). It stops early only when a Limit of at
 * most `pageSize` rows stops it once: an unfiltered scan reached through
 * streaming nodes alone (`limitAbove`), in no part of the plan the executor
 * may run again (`rerun`). `statement` is the read's text, with every
 * parameter bound, which states what the plan cannot.
 */
export const pageIndexWalkViolations = ({
  read,
  tableName,
  pageIndex,
  partialPredicate,
  pageSize,
  statement,
  scans,
}: {
  read: string;
  tableName: string;
  pageIndex: string;
  /** The page index's predicate; null for a full index. */
  partialPredicate: string | null;
  /** The most rows one batch of the walk reads. */
  pageSize: number;
  statement: string;
  scans: readonly ScanOccurrence[];
}): string[] => {
  const takesEveryEntry = (filter: string | null) =>
    partialPredicate !== null &&
    (filter === null || sameConjuncts(filter, partialPredicate));
  const stopsWithinPage = ({ limitAbove, limitRows, rerun }: ScanOccurrence) =>
    limitAbove && !rerun && limitRows !== null && limitRows <= pageSize;
  const onTable = scans.filter(({ relation }) => relation === tableName);
  const planViolations =
    onTable.length === 0
      ? [`${read} reads no ${tableName}`]
      : onTable.flatMap((scan) => {
          const { nodeType, index, indexCond, filter } = scan;
          if (index !== pageIndex || !/^Index (Only )?Scan$/u.test(nodeType)) {
            return [
              `${read} reads ${tableName} by ${nodeType} on ${index ?? "no index"}, not ${pageIndex}`,
            ];
          }
          return indexCond === null &&
            !stopsWithinPage(scan) &&
            !takesEveryEntry(filter)
            ? [
                `${read} walks ${pageIndex} with no index condition${filter === null ? "" : ` and filter ${filter}`}`,
              ]
            : [];
        });
  return [
    ...walkStatementViolations(read, statement, pageSize),
    ...planViolations,
  ];
};

/** The workspace access view appears as `aw` over its base tables in EXPLAIN. */
export const withoutAuthorizationSubplans = (scan: ScanOccurrence): string => {
  let filter = scan.filter ?? "";
  for (const subplan of scan.subplans) {
    // The authorization view: its membership branch is the matter access
    // function (or, in a plan recorded before it, the tables it reads).
    if (
      subplan.name !== null &&
      subplan.relations.includes("aw") &&
      (subplan.relations.includes("stella_authorized_workspace_ids") ||
        (subplan.relations.includes("workspace_members") &&
          subplan.relations.includes("workspaces")))
    ) {
      const escapedName = subplan.name.replaceAll(
        /[.*+?^${}()|[\]\\]/gu,
        "\\$&",
      );
      filter = filter.replaceAll(new RegExp(`${escapedName}(?!\\d)`, "gu"), "");
    }
  }
  return filter;
};

const hasSubplan = (filter: string): boolean =>
  /\b(?:SubPlan|EXISTS)\b/iu.test(filter);

/** Postgres parenthesizes boolean groups in Filter text. Check each OR group. */
const hasOrSubplan = (filter: string): boolean => {
  const arms: string[] = [];
  const groups: string[] = [];
  let depth = 0;
  let armStart = 0;
  let groupStart = 0;
  let quote: "'" | '"' | null = null;
  for (let index = 0; index < filter.length; index += 1) {
    const char = filter[index];
    if (char === quote) {
      if (filter[index + 1] === quote) {
        index += 1;
      } else {
        quote = null;
      }
      continue;
    }
    if (quote !== null) {
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (char === "(") {
      if (depth === 0) {
        groupStart = index + 1;
      }
      depth += 1;
      continue;
    }
    if (char === ")") {
      depth -= 1;
      if (depth === 0) {
        groups.push(filter.slice(groupStart, index));
      }
      continue;
    }
    if (
      depth === 0 &&
      filter.slice(index, index + 2).toUpperCase() === "OR" &&
      !/[A-Za-z0-9_]/u.test(filter[index - 1] ?? "") &&
      !/[A-Za-z0-9_]/u.test(filter[index + 2] ?? "")
    ) {
      arms.push(filter.slice(armStart, index));
      armStart = index + 2;
      index += 1;
    }
  }
  if (arms.length > 0) {
    arms.push(filter.slice(armStart));
    if (arms.some(hasSubplan)) {
      return true;
    }
  }
  return groups.some(hasOrSubplan);
};

/** Return violations for guarded scans; rows remain available for reporting. */
export const accessPathViolations = (
  scans: readonly ScanOccurrence[],
  expected: readonly AccessPath[],
  scanClass: "point" | "page" | "aggregate",
  allowAggregateSeqScan: boolean,
): string[] => {
  const violations: string[] = [];
  const actualGuarded = scans.filter((scan) =>
    guardedTables.has(scan.relation),
  );
  const matches = (scan: ScanOccurrence, path: AccessPath): boolean => {
    if (path.position !== undefined) {
      return scan.position === path.position;
    }
    if (path.alias !== undefined) {
      return scan.alias === path.alias;
    }
    // The occurrence is the relation's zero-based DFS position in this plan.
    return (
      scan.relation === path.relation &&
      actualGuarded
        .filter((candidate) => candidate.relation === scan.relation)
        .indexOf(scan) === path.occurrence
    );
  };
  for (const scan of actualGuarded) {
    const targets = expected.filter((path) => matches(scan, path));
    const target = targets.at(0);
    if (target === undefined || targets.length !== 1) {
      violations.push(`${scan.position}: uncontracted ${scan.relation} scan`);
    } else if (
      target.relation !== scan.relation ||
      target.nodeType !== scan.nodeType ||
      target.index !== scan.index
    ) {
      violations.push(
        `${scan.position}: expected ${target.nodeType}/${target.index ?? "none"}, got ${scan.nodeType}/${scan.index ?? "none"} on ${scan.relation}`,
      );
    }
    if (
      scan.nodeType === "Seq Scan" &&
      !(scanClass === "aggregate" && allowAggregateSeqScan)
    ) {
      violations.push(`${scan.position}: Seq Scan on ${scan.relation}`);
    }
    // The right index read from end to end is still a walk, not a lookup.
    if (
      scanClass === "point" &&
      scan.index !== null &&
      scan.indexCond === null
    ) {
      violations.push(
        `${scan.position}: point read walks ${scan.index} with no index condition`,
      );
    }
    if (scan.filter !== null) {
      const filter = withoutAuthorizationSubplans(scan);
      if (hasOrSubplan(filter)) {
        violations.push(`${scan.position}: OR with a subplan`);
      }
      if (hasSubplan(filter) && scan.indexCond === null) {
        violations.push(
          `${scan.position}: residual subplan without index condition`,
        );
      }
    }
  }
  for (const path of expected) {
    const matching = actualGuarded.filter((scan) => matches(scan, path));
    if (matching.length !== 1) {
      const locator =
        path.position ??
        path.alias ??
        `${path.relation}[${path.occurrence === undefined ? "missing" : String(path.occurrence)}]`;
      violations.push(
        `${locator}: expected one ${path.relation} scan, found ${matching.length}`,
      );
    }
  }
  return violations;
};
