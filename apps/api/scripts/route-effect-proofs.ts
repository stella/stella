import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

/**
 * Reports the declared reads one CI test shard proved read only, mapped to
 * the committed proofs (`route-effect-read-only-runs.json`). The uploaded
 * reports give the share of committed proofs a run re-proved; a committed
 * proof no shard of a full run names has lost its proving test.
 *
 * The shard's route tests append one `METHOD path` per proven read to the
 * file `ROUTE_EFFECT_PROOF_FILE` names (see `pglite-test-db.ts`). A test that
 * mounts a route table without its prefix proves the declared read whose path
 * ends with the mounted one, when exactly one does.
 *
 * CI runs it in a step that may follow a failed install, so it imports only
 * built-ins.
 */

const READ_SCALING = "src/tests/read-scaling";
const READ_ONLY_RUNS = `${READ_SCALING}/route-effect-read-only-runs.json`;

const fail = (message: string): never => {
  console.error(`error: ${message}`);
  process.exit(1);
};

const readIds = (file: string): string[] => {
  const parsed: unknown = JSON.parse(readFileSync(file, "utf-8"));
  return Array.isArray(parsed) &&
    parsed.every((id): id is string => typeof id === "string")
    ? parsed
    : fail(`${file} must be a list of route ids`);
};

const splitId = (id: string) => {
  const space = id.indexOf(" ");
  return { method: id.slice(0, space), routePath: id.slice(space + 1) };
};

/** The declared read a proof line names, or undefined when none or several match. */
export const mountedRead = (
  line: string,
  declared: readonly string[],
): string | undefined => {
  if (declared.includes(line)) {
    return line;
  }
  const { method, routePath } = splitId(line);
  const matches = declared.filter((id) => {
    const route = splitId(id);
    return route.method === method && route.routePath.endsWith(routePath);
  });
  return matches.length === 1 ? matches[0] : undefined;
};

type ProofReport = {
  /** Committed proofs this shard proved again. */
  proven: string[];
  /** Proof lines naming no single committed proof (a test-only route). */
  unmapped: string[];
};

export const reportRouteEffectProofs = ({
  lines,
  committed,
}: {
  lines: readonly string[];
  committed: readonly string[];
}): ProofReport => {
  const proven = new Set<string>();
  const unmapped = new Set<string>();
  for (const line of lines) {
    const id = mountedRead(line, committed);
    if (id === undefined) {
      unmapped.add(line);
    } else {
      proven.add(id);
    }
  }
  return {
    proven: [...proven].toSorted(),
    unmapped: [...unmapped].toSorted(),
  };
};

if (import.meta.main) {
  const proofFile = process.argv[2] ?? fail("usage: <proof file>");
  const apiRoot = path.resolve(import.meta.dir, "..");
  const lines = existsSync(proofFile)
    ? readFileSync(proofFile, "utf-8")
        .split("\n")
        .filter((line) => line.length > 0)
    : [];
  const committed = readIds(path.join(apiRoot, READ_ONLY_RUNS));
  const { proven, unmapped } = reportRouteEffectProofs({ lines, committed });
  process.stdout.write(
    `${JSON.stringify({ event: "route_effect_proofs", committed: committed.length, proven, unmapped })}\n`,
  );
}
