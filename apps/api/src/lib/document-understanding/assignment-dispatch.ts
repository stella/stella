import { panic } from "better-result";
import { sql } from "drizzle-orm";
import * as v from "valibot";

const PREPARE = "--prepare-assigned";
const PUBLISH = "--publish-assigned";
const generationSchema = v.pipe(v.string(), v.uuid(), v.toLowerCase());
const readerArguments = v.strictTuple([
  v.literal("--read-assigned"),
  generationSchema,
]);
const dispatchArguments = v.strictTuple([
  v.picklist([PREPARE, PUBLISH]),
  v.pipe(v.string(), v.regex(/^[a-z_][a-z0-9_]{0,62}$/u)),
  generationSchema,
]);

export type AssignmentTarget = { login: string; generation: string };

export const assignmentDispatch = ({
  argv,
  claimMode,
  assignmentKey,
}: {
  argv: string[];
  claimMode: "leased" | "direct";
  assignmentKey: string | undefined;
}) => {
  if (claimMode === "leased") {
    const reader = v.safeParse(readerArguments, argv);
    if (!reader.success || !assignmentKey) {
      return panic("Expected a reader operation and lease generation");
    }
    return { operation: "read", generation: reader.output[1] } as const;
  }
  if (argv.length === 0) {
    if (assignmentKey !== undefined) {
      return panic("An assignment key requires a dispatcher operation");
    }
    return undefined;
  }
  const parsed = v.safeParse(dispatchArguments, argv);
  if (!parsed.success || !assignmentKey) {
    return panic(
      "Expected a dispatcher operation, reader login and lease generation",
    );
  }
  const [operation, login, generation] = parsed.output;
  return {
    operation:
      operation === PREPARE ? ("prepare" as const) : ("publish" as const),
    target: { login, generation },
  };
};

// Both sides of the encrypted handoff must select the slot for this key.
// A delayed invocation must never pick up the slot's next generation.
export const activeAssignment = ({
  login,
  generation,
}: AssignmentTarget) => sql`
  l.worker_oid = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = ${login})
  AND l.lease_id = ${generation}::uuid
  AND l.issued_at <= statement_timestamp() AND l.expires_at > statement_timestamp()
`;

const POLL_INTERVAL_MS = 5000;
// Reserve the last minute of a five-minute lease for transfer and scheduling jitter.
const MAX_POLLS = 48;

export const waitForAssignedReading = async <T>(
  poll: () => Promise<{ ready: boolean; runId: T } | undefined>,
  sleep: (ms: number) => Promise<void>,
) => {
  for (let attempt = 0; attempt < MAX_POLLS; attempt += 1) {
    const row = await poll();
    if (!row) {
      return { status: "inactive" } as const;
    }
    if (row.ready) {
      return { status: "ready", runId: row.runId } as const;
    }
    if (attempt + 1 < MAX_POLLS) {
      await sleep(POLL_INTERVAL_MS);
    }
  }
  return { status: "timeout" } as const;
};
