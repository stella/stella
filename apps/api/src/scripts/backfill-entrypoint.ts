import { panic } from "better-result";

import { DOCUMENT_STRUCTURE_VERSION } from "@/api/lib/document-understanding/layers";

import { readRepairArguments } from "./repair-flags";

type ParserOptions = {
  args: readonly string[];
  environment?: Readonly<Record<string, string | undefined>>;
  now?: () => Date;
};

const readArguments = ({
  args,
  environment = {},
  now = () => new Date(),
}: ParserOptions) => {
  const { value, integer, uuid } = readRepairArguments(args);
  const after = value("after");
  return { value, integer, uuid, after, now, environment, args };
};

/**
 * A report-by-default backfill's mode: `--apply` writes, `--dry-run` (the
 * default) only reports. Bare flags, and never both.
 */
const readApplyFlag = (args: readonly string[]): boolean => {
  if (
    args.some(
      (arg) => arg.startsWith("--apply=") || arg.startsWith("--dry-run="),
    )
  ) {
    panic("--apply and --dry-run do not accept values");
  }
  if (args.includes("--apply") && args.includes("--dry-run")) {
    panic("--apply contradicts --dry-run");
  }
  return args.includes("--apply");
};

type BackfillPlan = { name: string; tableName: string; initialSize: number };
/** Operator backfills are bulk work: they yield the slot to any refresh. */
type BackfillRuntimeOptions = BackfillPlan & {
  slotPriority: { kind: "backfill" };
};

const withRuntime = <Plan extends BackfillPlan>(plan: Plan) => ({
  ...plan,
  open: <Runtime>(
    createRuntime: (options: BackfillRuntimeOptions) => Runtime,
    target?: { name: string; tableName: string },
  ) =>
    createRuntime({
      name: target?.name ?? plan.name,
      tableName: target?.tableName ?? plan.tableName,
      initialSize: plan.initialSize,
      slotPriority: { kind: "backfill" },
    }),
});

export const backfillEntrypoints = {
  "citation-authority": (options: ParserOptions) => {
    const { value, integer, after, now } = readArguments(options);
    if (
      after !== undefined &&
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(
        after,
      )
    ) {
      panic("--after requires a decision id");
    }
    const rawAsOf = value("as-of");
    const asOf = rawAsOf === undefined ? now() : new Date(rawAsOf);
    if (Number.isNaN(asOf.getTime())) {
      panic("--as-of requires an ISO timestamp");
    }
    return withRuntime({
      name: `citation-authority:${asOf.toISOString()}:${after ?? "start"}`,
      tableName: "case_law_decisions",
      initialSize: integer("batch", 100),
      after,
      asOf,
    });
  },
  "citation-keys": (options: ParserOptions) => {
    const { args } = readArguments(options);
    if (args.length > 0) {
      panic(`Unsupported argument: ${args.join(" ")}`);
    }
    return withRuntime({
      name: "citation-keys:missing",
      tableName: "case_law_decisions",
      initialSize: 5000,
    });
  },
  "source-document-ids": (options: ParserOptions) => {
    const { value } = readArguments(options);
    return withRuntime({
      name: "source-document-ids",
      tableName: "case_law_decisions",
      initialSize: 2000,
      adapter: value("adapter") ?? null,
    });
  },
  "legislation-work-names": (options: ParserOptions) => {
    const { args, integer, uuid } = readArguments(options);
    const after = uuid("after");
    return withRuntime({
      name: `legislation-work-names:${after ?? "start"}`,
      tableName: "legislation_documents",
      initialSize: integer("page", 1000),
      limit: integer("limit", 200_000),
      apply: readApplyFlag(args),
      after,
    });
  },
  "legislation-corpus-storage": (options: ParserOptions) => {
    const { args, integer, uuid } = readArguments(options);
    const after = uuid("after");
    return withRuntime({
      name: `legislation-corpus-storage:${after ?? "start"}`,
      tableName: "legislation_documents",
      // Documents written at once, each paying three object PUTs outside
      // the transaction.
      initialSize: integer("page", 4),
      limit: integer("limit", 100_000),
      apply: readApplyFlag(args),
      after,
    });
  },
  "legislation-version-changes": (options: ParserOptions) => {
    const { args, integer, after } = readArguments(options);
    return withRuntime({
      name: `legislation-version-changes:${after ?? "start"}`,
      tableName: "legislation_documents",
      // Works, not rows: each one compares its consolidations pairwise.
      initialSize: integer("page", 20),
      limit: integer("limit", 100_000),
      apply: readApplyFlag(args),
      after,
    });
  },
  "skill-citations": (options: ParserOptions) => {
    const { args, integer } = readArguments(options);
    return withRuntime({
      name: "skill-citations",
      tableName: "agent_skill_citations",
      initialSize: 8,
      limit: integer("limit", 10_000),
      apply: readApplyFlag(args),
    });
  },
  "document-structure": (options: ParserOptions) => {
    const { environment } = readArguments(options);
    const initialSize = Number(
      environment["DOCUMENT_STRUCTURE_BACKFILL_BATCH_SIZE"] ?? 200,
    );
    if (!Number.isSafeInteger(initialSize) || initialSize < 1) {
      panic(
        "DOCUMENT_STRUCTURE_BACKFILL_BATCH_SIZE requires a positive integer",
      );
    }
    // One checkpoint per builder version: a version bump walks again.
    return withRuntime({
      name: `document-structure:v${DOCUMENT_STRUCTURE_VERSION}`,
      tableName: "document_processing_runs",
      initialSize,
    });
  },
  "property-roles": (options: ParserOptions) => {
    const { environment } = readArguments(options);
    const initialSize = Number(
      environment["PROPERTY_ROLE_BACKFILL_BATCH_SIZE"] ?? 100,
    );
    if (!Number.isSafeInteger(initialSize) || initialSize < 1) {
      panic("PROPERTY_ROLE_BACKFILL_BATCH_SIZE requires a positive integer");
    }
    return withRuntime({
      name: "property-roles",
      tableName: "properties",
      initialSize,
    });
  },
  "cz-us-judge-relink": (_options: ParserOptions) =>
    withRuntime({
      name: "cz-us-judge-relink",
      tableName: "case_law_decision_judges",
      initialSize: 500,
    }),
  "statute-citation-counts": (_options: ParserOptions) =>
    withRuntime({
      name: "statute-citation-counts",
      tableName: "case_law_decisions",
      initialSize: 500,
    }),
  "statute-slugs": (_options: ParserOptions) =>
    withRuntime({
      name: "statute-slugs",
      tableName: "legislation_documents",
      initialSize: 200,
    }),
};
