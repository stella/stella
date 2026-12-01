import { panic } from "better-result";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import * as v from "valibot";

/**
 * Checks the declared reads one CI test shard proved read only against the
 * committed proofs, so the committed list is refreshed from CI runs: a read
 * a route test ran read only must leave the unverified-read baseline for
 * `route-effect-read-only-runs.json`.
 *
 * The shard's route tests append one `METHOD path` per proven read to the
 * file `ROUTE_EFFECT_PROOF_FILE` names (see `pglite-test-db.ts`). A test that
 * mounts a route table without its prefix proves the declared read whose path
 * ends with the mounted one, when exactly one does.
 */

const READ_SCALING = "src/tests/read-scaling";
const READ_ONLY_RUNS = `${READ_SCALING}/route-effect-read-only-runs.json`;
const UNVERIFIED_READS = `${READ_SCALING}/unverified-reads.json`;

const readIds = (file: string): string[] => {
  const parsed = v.safeParse(
    v.array(v.string()),
    JSON.parse(readFileSync(file, "utf-8")),
  );
  return parsed.success
    ? parsed.output
    : panic(`${file} must be a list of route ids`);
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

type ProofCheck = {
  /** Declared reads this shard proved, mapped to their mounted ids. */
  proven: string[];
  /** Proof lines naming no single declared read (a test-only route). */
  unmapped: string[];
  /** Proven here but still on the unverified-read baseline. */
  fresh: string[];
};

export const checkRouteEffectProofs = ({
  lines,
  committed,
  baseline,
}: {
  lines: readonly string[];
  committed: readonly string[];
  baseline: readonly string[];
}): ProofCheck => {
  const declared = [...committed, ...baseline];
  const proven = new Set<string>();
  const unmapped = new Set<string>();
  for (const line of lines) {
    const id = mountedRead(line, declared);
    if (id === undefined) {
      unmapped.add(line);
    } else {
      proven.add(id);
    }
  }
  const onBaseline = new Set(baseline);
  return {
    proven: [...proven].toSorted(),
    unmapped: [...unmapped].toSorted(),
    fresh: [...proven].filter((id) => onBaseline.has(id)).toSorted(),
  };
};

if (import.meta.main) {
  const proofFile = process.argv[2] ?? panic("usage: <proof file>");
  const apiRoot = path.resolve(import.meta.dir, "..");
  const lines = existsSync(proofFile)
    ? readFileSync(proofFile, "utf-8")
        .split("\n")
        .filter((line) => line.length > 0)
    : [];
  const { proven, unmapped, fresh } = checkRouteEffectProofs({
    lines,
    committed: readIds(path.join(apiRoot, READ_ONLY_RUNS)),
    baseline: readIds(path.join(apiRoot, UNVERIFIED_READS)),
  });
  process.stdout.write(
    `${JSON.stringify({ event: "route_effect_proofs", proven: proven.length, unmapped: unmapped.length, fresh: fresh.length })}\n`,
  );
  if (fresh.length > 0) {
    process.stderr.write(
      `Route tests ran these declared reads read only. Move each from ${UNVERIFIED_READS} to ${READ_ONLY_RUNS}:\n${fresh.map((id) => `  ${id}`).join("\n")}\n`,
    );
    process.exit(1);
  }
}
