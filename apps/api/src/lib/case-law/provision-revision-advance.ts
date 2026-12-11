/**
 * Command line of `advance-provision-extraction-revision.ts`, and the run it
 * drives: register a provision extraction revision for a jurisdiction and
 * advance its desired revision and current floor through the owner-only
 * setter, in one transaction.
 *
 * The revision tuple (engine input digest, profile digest, projection
 * revision) is computed by the extraction worker's build, which lives outside
 * this repository, so the operator passes it and the run checks it against
 * the registry: an existing row must match exactly, a missing one is
 * inserted. The pending clock reads the seed walk's completion only, so an
 * advance never reopens it; the setter refuses a floor raise that would leave
 * an extraction below the floor without queued work.
 */
import { panic, Result, TaggedError } from "better-result";
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { isCaseLawJurisdiction } from "@stll/api-contract/case-law-jurisdictions";
import type { CaseLawJurisdiction } from "@stll/api-contract/case-law-jurisdictions";

import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { executedRows } from "@/api/lib/db/executed-rows";
import { isRecord } from "@/api/lib/type-guards";

const PROVISION_REVISION_ADVANCE_USAGE = `Usage: bun run src/scripts/advance-provision-extraction-revision.ts [options]

  --jurisdiction <code>          Required. Case-law jurisdiction, such as CZE.
  --revision <n>                 Required. The desired extraction revision.
  --min-current <n>              Required. The oldest revision still current;
                                 at most --revision.
  --engine-input-digest <hex>    Required. 64 lowercase hex characters.
  --profile-digest <hex>         Required. 64 lowercase hex characters.
  --projection-revision <n>      Required. The span projection revision.
  --apply                        Register and advance. Omitted, the run
                                 prints what it would change and writes nothing.

The tuple comes from the extraction worker build that runs --revision.`;

const INTEGER_MAX = 2_147_483_647;
const SMALLINT_MAX = 32_767;
const DIGEST = /^[0-9a-f]{64}$/u;
const POSITIVE = /^[1-9]\d*$/u;
const LOCK_TIMEOUT = "5s";

class ProvisionRevisionAdvanceError extends TaggedError(
  "ProvisionRevisionAdvanceError",
)<{ code: "invalid-arguments" | "refused"; message: string }> {}

type ProvisionRevisionTuple = {
  engineInputDigest: string;
  profileDigest: string;
  projectionRevision: number;
};

export type ProvisionRevisionAdvanceCommand = ProvisionRevisionTuple & {
  jurisdiction: CaseLawJurisdiction;
  revision: number;
  minCurrent: number;
  apply: boolean;
};

const VALUE_FLAGS = [
  "--jurisdiction",
  "--revision",
  "--min-current",
  "--engine-input-digest",
  "--profile-digest",
  "--projection-revision",
] as const;
type ValueFlag = (typeof VALUE_FLAGS)[number];

type ParseResult<T> = Result<T, ProvisionRevisionAdvanceError>;

const invalid = (message: string) =>
  Result.err(
    new ProvisionRevisionAdvanceError({
      code: "invalid-arguments",
      message: `${message}\n${PROVISION_REVISION_ADVANCE_USAGE}`,
    }),
  );

const isValueFlag = (flag: string): flag is ValueFlag =>
  VALUE_FLAGS.some((name) => name === flag);

const readFlags = (
  argv: readonly string[],
): ParseResult<{ values: ReadonlyMap<ValueFlag, string>; apply: boolean }> => {
  const values = new Map<ValueFlag, string>();
  let apply = false;
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index] ?? "";
    if (flag === "--apply") {
      if (apply) {
        return invalid("--apply was given more than once");
      }
      apply = true;
      continue;
    }
    if (!isValueFlag(flag)) {
      return invalid(`Unknown argument ${JSON.stringify(flag)}`);
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      return invalid(`${flag} requires a value`);
    }
    if (values.has(flag)) {
      return invalid(`${flag} was given more than once`);
    }
    values.set(flag, value);
    index += 1;
  }
  return Result.ok({ values, apply });
};

const readPositive = (
  values: ReadonlyMap<ValueFlag, string>,
  flag: ValueFlag,
  max: number,
): ParseResult<number> => {
  const raw = values.get(flag);
  if (raw === undefined) {
    return invalid(`${flag} is required`);
  }
  const value = Number(raw);
  return POSITIVE.test(raw) && value <= max
    ? Result.ok(value)
    : invalid(
        `${flag} must be an integer from 1 to ${String(max)}, got: ${raw}`,
      );
};

const readDigest = (
  values: ReadonlyMap<ValueFlag, string>,
  flag: ValueFlag,
): ParseResult<string> => {
  const raw = values.get(flag);
  if (raw === undefined) {
    return invalid(`${flag} is required`);
  }
  return DIGEST.test(raw)
    ? Result.ok(raw)
    : invalid(`${flag} must be 64 lowercase hex characters`);
};

export const parseProvisionRevisionAdvanceArguments = (
  argv: readonly string[],
): ParseResult<ProvisionRevisionAdvanceCommand> =>
  Result.gen(function* () {
    const { values, apply } = yield* readFlags(argv);
    const jurisdiction = values.get("--jurisdiction");
    if (jurisdiction === undefined) {
      return yield* invalid("--jurisdiction is required");
    }
    if (!isCaseLawJurisdiction(jurisdiction)) {
      return yield* invalid(
        `--jurisdiction must be a case-law jurisdiction, got: ${jurisdiction}`,
      );
    }
    const revision = yield* readPositive(values, "--revision", INTEGER_MAX);
    const minCurrent = yield* readPositive(
      values,
      "--min-current",
      INTEGER_MAX,
    );
    if (minCurrent > revision) {
      return yield* invalid("--min-current must not exceed --revision");
    }
    return Result.ok({
      jurisdiction,
      revision,
      minCurrent,
      engineInputDigest: yield* readDigest(values, "--engine-input-digest"),
      profileDigest: yield* readDigest(values, "--profile-digest"),
      projectionRevision: yield* readPositive(
        values,
        "--projection-revision",
        SMALLINT_MAX,
      ),
      apply,
    });
  });

type Executor = { execute: (query: SQL) => PromiseLike<unknown> };

/** Root (owner) transactions: the setter and the registry are owner-only writes. */
export type ProvisionRevisionAdvanceDb = {
  transaction: <T>(fn: (tx: Executor) => Promise<T>) => Promise<T>;
};

type CurrentRevision = {
  desired: number;
  minCurrent: number;
  changedAt: string;
};

type Cursor = { name: string; completedAt: string | null };

type ProvisionRevisionAdvancePlan = {
  current: CurrentRevision | null;
  registry:
    | { type: "absent" }
    | { type: "matches" }
    | { type: "differs"; registered: ProvisionRevisionTuple };
  cursors: Cursor[];
  /** Extractions published below the new floor with no queued work. */
  stranded: number;
  refusal: string | null;
};

const rowsOf = async (tx: Executor, query: SQL): Promise<unknown[]> =>
  executedRows(await tx.execute(query));

const field = (row: unknown, key: string): unknown =>
  isRecord(row) ? row[key] : panic(`Provision revision row has no ${key}`);

const integerField = (row: unknown, key: string): number => {
  const value = field(row, key);
  return typeof value === "number" && Number.isSafeInteger(value)
    ? value
    : panic(`Provision revision ${key} is not an integer`);
};

const textField = (row: unknown, key: string): string => {
  const value = field(row, key);
  return typeof value === "string"
    ? value
    : panic(`Provision revision ${key} is not text`);
};

const nullableTextField = (row: unknown, key: string): string | null =>
  field(row, key) === null ? null : textField(row, key);

const readCurrent = async (
  tx: Executor,
  jurisdiction: string,
): Promise<CurrentRevision | null> => {
  const row = (
    await rowsOf(
      tx,
      sql`SELECT desired_revision AS desired, min_current_revision AS "minCurrent",
        changed_at::text AS "changedAt"
      FROM case_law_provision_extraction_revisions WHERE jurisdiction = ${jurisdiction}`,
    )
  ).at(0);
  return row === undefined
    ? null
    : {
        desired: integerField(row, "desired"),
        minCurrent: integerField(row, "minCurrent"),
        changedAt: textField(row, "changedAt"),
      };
};

const readRegistered = async (
  tx: Executor,
  { jurisdiction, revision }: ProvisionRevisionAdvanceCommand,
): Promise<ProvisionRevisionTuple | null> => {
  const row = (
    await rowsOf(
      tx,
      sql`SELECT engine_input_digest AS "engineInputDigest", profile_digest AS "profileDigest",
        projection_revision AS "projectionRevision"
      FROM case_law_provision_extraction_revisions_registry
      WHERE revision = ${revision} AND jurisdiction = ${jurisdiction}`,
    )
  ).at(0);
  return row === undefined
    ? null
    : {
        engineInputDigest: textField(row, "engineInputDigest"),
        profileDigest: textField(row, "profileDigest"),
        projectionRevision: integerField(row, "projectionRevision"),
      };
};

const sameTuple = (
  left: ProvisionRevisionTuple,
  right: ProvisionRevisionTuple,
): boolean =>
  left.engineInputDigest === right.engineInputDigest &&
  left.profileDigest === right.profileDigest &&
  left.projectionRevision === right.projectionRevision;

const readPlan = async (
  tx: Executor,
  command: ProvisionRevisionAdvanceCommand,
): Promise<ProvisionRevisionAdvancePlan> => {
  const current = await readCurrent(tx, command.jurisdiction);
  const registered = await readRegistered(tx, command);
  const cursors = (
    await rowsOf(
      tx,
      sql`SELECT name, completed_at::text AS "completedAt"
      FROM case_law_provision_repair_cursors ORDER BY name`,
    )
  ).map((row) => ({
    name: textField(row, "name"),
    completedAt: nullableTextField(row, "completedAt"),
  }));
  const raisesFloor = command.minCurrent > (current?.minCurrent ?? 0);
  const stranded = raisesFloor
    ? integerField(
        (
          await rowsOf(
            tx,
            sql`SELECT count(*)::integer AS stranded FROM case_law_provision_extractions
            WHERE published_jurisdiction = ${command.jurisdiction}
              AND published_revision < ${command.minCurrent} AND due_at IS NULL`,
          )
        ).at(0),
        "stranded",
      )
    : 0;
  const registry = registryState(registered, command);
  return {
    current,
    registry,
    cursors,
    stranded,
    refusal: refusalOf({ command, current, registry, stranded }),
  };
};

const registryState = (
  registered: ProvisionRevisionTuple | null,
  command: ProvisionRevisionAdvanceCommand,
): ProvisionRevisionAdvancePlan["registry"] => {
  if (registered === null) {
    return { type: "absent" };
  }
  return sameTuple(registered, command)
    ? { type: "matches" }
    : { type: "differs", registered };
};

const refusalOf = ({
  command,
  current,
  registry,
  stranded,
}: Omit<ProvisionRevisionAdvancePlan, "cursors" | "refusal"> & {
  command: ProvisionRevisionAdvanceCommand;
}): string | null => {
  if (registry.type === "differs") {
    return `revision ${String(command.revision)} is registered for ${command.jurisdiction} with a different tuple`;
  }
  if (current !== null && command.revision < current.desired) {
    return `the desired revision never decreases (now ${String(current.desired)})`;
  }
  if (current !== null && command.minCurrent < current.minCurrent) {
    return `the current floor never decreases (now ${String(current.minCurrent)})`;
  }
  return stranded > 0
    ? `${String(stranded)} extractions published below revision ${String(command.minCurrent)} have no queued work`
    : null;
};

/** One output line: a label and its `key=value` fields. */
const line = (
  label: string,
  fields: readonly (readonly [string, string | number | null])[],
): string =>
  [
    label,
    ...fields.map(([key, value]) => `${key}=${String(value ?? "null")}`),
  ].join(" ");

const tupleFields = (tuple: ProvisionRevisionTuple) =>
  [
    ["engine_input_digest", tuple.engineInputDigest],
    ["profile_digest", tuple.profileDigest],
    ["projection_revision", tuple.projectionRevision],
  ] as const;

const registryLine = (
  command: ProvisionRevisionAdvanceCommand,
  registry: ProvisionRevisionAdvancePlan["registry"],
): string => {
  const revision = ["revision", command.revision] as const;
  switch (registry.type) {
    case "absent":
      return line("REGISTRY", [
        revision,
        ["status", "absent-would-insert"],
        ...tupleFields(command),
      ]);
    case "matches":
      return line("REGISTRY", [
        revision,
        ["status", "registered-matches"],
        ...tupleFields(command),
      ]);
    case "differs":
      return line("REGISTRY", [
        revision,
        ["status", "registered-differs"],
        ...tupleFields(registry.registered),
      ]);
    default:
      return panic("Unhandled registry state");
  }
};

const describePlan = (
  command: ProvisionRevisionAdvanceCommand,
  plan: ProvisionRevisionAdvancePlan,
): string[] => [
  line("CURRENT", [
    ["jurisdiction", command.jurisdiction],
    ["desired", plan.current?.desired ?? null],
    ["min_current", plan.current?.minCurrent ?? null],
    ["changed_at", plan.current?.changedAt ?? null],
  ]),
  registryLine(command, plan.registry),
  // The pending clock reads the seed walk's completion only: no handoff.
  ...plan.cursors.map((cursor) =>
    line("CURSOR", [
      ["name", cursor.name],
      ["completed_at", cursor.completedAt],
      ["change", "none"],
    ]),
  ),
  line("STRANDED", [["below_floor_unqueued", plan.stranded]]),
  line("RESULT", [
    ["desired", command.revision],
    ["min_current", command.minCurrent],
  ]),
];

/**
 * Prints the plan, then in an apply run registers the tuple and advances the
 * revision in the same transaction. A refused plan throws before any write;
 * a dry run reads only.
 */
export const runProvisionRevisionAdvance = async (
  command: ProvisionRevisionAdvanceCommand,
  {
    db,
    write,
  }: { db: ProvisionRevisionAdvanceDb; write: (line: string) => void },
): Promise<ProvisionRevisionAdvancePlan> =>
  await withAggregateTransaction(db, async (tx) => {
    await tx.execute(
      sql`SELECT set_config('lock_timeout', ${LOCK_TIMEOUT}, true)`,
    );
    const plan = await readPlan(tx, command);
    for (const planned of describePlan(command, plan)) {
      write(planned);
    }
    if (plan.refusal !== null) {
      throw new ProvisionRevisionAdvanceError({
        code: "refused",
        message: `Refused: ${plan.refusal}`,
      });
    }
    if (!command.apply) {
      write("DRY_RUN apply=false");
      return plan;
    }
    if (plan.registry.type === "absent") {
      // audit: skip - operator registration of global corpus extraction state
      await tx.execute(sql`INSERT INTO case_law_provision_extraction_revisions_registry
          (revision, jurisdiction, engine_input_digest, profile_digest, projection_revision)
        VALUES (${command.revision}, ${command.jurisdiction}, ${command.engineInputDigest},
          ${command.profileDigest}, ${command.projectionRevision})
        ON CONFLICT ON CONSTRAINT case_law_provision_extraction_revisions_registry_pkey DO NOTHING`);
      const registered = await readRegistered(tx, command);
      if (registered === null || !sameTuple(registered, command)) {
        throw new ProvisionRevisionAdvanceError({
          code: "refused",
          message: `Refused: revision ${String(command.revision)} was registered concurrently with a different tuple`,
        });
      }
    }
    await tx.execute(
      sql`SELECT set_case_law_provision_extraction_revision(${command.jurisdiction}, ${command.revision}, ${command.minCurrent})`,
    );
    const applied =
      (await readCurrent(tx, command.jurisdiction)) ??
      panic("The advanced revision row is missing");
    write(
      line("APPLIED", [
        ["desired", applied.desired],
        ["min_current", applied.minCurrent],
        ["changed_at", applied.changedAt],
      ]),
    );
    return plan;
  });
