import { readFileSync } from "node:fs";
import path from "node:path";

import { dockerfileImages, inventoryEntry } from "./ci-service-images";
import mirrorImages from "./ci-service-images.json" with { type: "json" };

/**
 * Every workflow step and composite action step that reaches the CI mirror
 * lookup (scripts/ci-service-images.ts resolution modes, run-in-image.sh, or
 * a local action that runs one of them), with whether a GHCR login is in
 * effect when it runs and which declared upstreams it can resolve. A merge
 * group fails closed only for Docker Hub entries, so those callers need a
 * login; scripts/ci-mirror-callers.json is the reviewed table.
 */
export type MirrorCaller = {
  caller: string;
  /** Whether a GHCR login is in effect before the step ("caller": decided by the job using the action). */
  login: "yes" | "no" | "caller";
  /** Declared upstreams the step can resolve. */
  upstreams: string;
  /** Of those, the ones resolved without a GHCR login (for an action step: when its caller has none). */
  withoutLogin: string;
};

const ROOT = path.resolve(import.meta.dir, "..");
const DIRECT =
  /ci-service-images\.ts["']?\s+--(?:image|resolve|compose|build-contexts|build|pull)\b|run-in-image\.sh/u;

type Step = Record<string, unknown>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown) => (typeof value === "string" ? value : "");
const steps = (value: unknown): Step[] =>
  Array.isArray(value) ? value.filter(isRecord) : [];
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf-8");
const parse = (file: string): unknown => Bun.YAML.parse(read(file));

const actionName = (uses: string) =>
  /^\.\/\.github\/actions\/([^/@]+)$/u.exec(uses)?.at(1);

const upstreamOf = (reference: string) => inventoryEntry(reference)?.upstream;

const playwrightUpstream = () =>
  upstreamOf(read(".github/actions/setup-playwright/image.txt").trim());

const dockerfileUpstreams = (file: string) =>
  dockerfileImages(read(file)).flatMap((image) => upstreamOf(image) ?? []);

const composeUpstreams = (file: string) => {
  const document = parse(file);
  const services =
    isRecord(document) && isRecord(document["services"])
      ? Object.values(document["services"])
      : [];
  return services.flatMap((service) => {
    if (!isRecord(service)) {
      return [];
    }
    const image = text(service["image"]);
    const build = service["build"];
    const dockerfile = isRecord(build) ? text(build["dockerfile"]) : "";
    const context = isRecord(build) ? text(build["context"]) || "." : ".";
    const declared = image ? upstreamOf(image) : undefined;
    return [
      ...(declared === undefined ? [] : [declared]),
      ...(dockerfile
        ? dockerfileUpstreams(
            path.join(path.dirname(file), context, dockerfile),
          )
        : []),
    ];
  });
};

/** The declared upstreams a step's own command can resolve. */
const directUpstreams = (run: string): string[] => {
  const found: string[] = [];
  if (run.includes("run-in-image.sh")) {
    found.push(playwrightUpstream() ?? "undeclared");
  }
  if (/ci-service-images\.ts["']?\s+--resolve\b/u.test(run)) {
    found.push(...mirrorImages.map(({ upstream }) => upstream));
  }
  for (const match of run.matchAll(
    /ci-service-images\.ts["']?\s+--compose\s+["']?([\w./-]+)/gu,
  )) {
    found.push(...composeUpstreams(match[1] ?? ""));
  }
  for (const match of run.matchAll(
    /ci-service-images\.ts["']?\s+--image\s+["']?([^\s"')]+)/gu,
  )) {
    const reference = match[1] ?? "";
    found.push(
      reference.includes("$")
        ? "unresolved"
        : (upstreamOf(reference) ?? "undeclared"),
    );
  }
  for (const match of run.matchAll(
    /ci-service-images\.ts["']?\s+--(?:pull|build-contexts|build)\s+["']?([^\s"']+)/gu,
  )) {
    const file = match[1] ?? "";
    found.push(
      ...(file.includes("$") ? ["unresolved"] : dockerfileUpstreams(file)),
    );
  }
  return found;
};

const isGhcrLogin = (step: Step) => {
  const uses = text(step["uses"]);
  const options = isRecord(step["with"]) ? step["with"] : {};
  return (
    (uses.startsWith("docker/login-action@") ||
      actionName(uses) === "docker-login") &&
    text(options["registry"]) === "ghcr.io"
  );
};
const logsOut = (step: Step) =>
  /docker logout ghcr\.io|run-in-image\.sh/u.test(text(step["run"]));

type ActionSummary = {
  upstreams: string[];
  /** Resolved without a login whatever the caller does. */
  always: string[];
  /** Resolved without a login only when the caller has none. */
  callerDependent: string[];
  logsOut: boolean;
  rows: MirrorCaller[];
};

const join = (values: Iterable<string>) =>
  [...new Set(values)].toSorted().join(", ");

/** What a step exposes, given the login state before it. */
const exposure = (
  login: MirrorCaller["login"],
  run: string,
  inner: ActionSummary | undefined,
) => {
  const upstreams = DIRECT.test(run)
    ? directUpstreams(run)
    : (inner?.upstreams ?? []);
  if (DIRECT.test(run) || inner === undefined) {
    return {
      upstreams,
      always: login === "no" ? upstreams : [],
      callerDependent: login === "caller" ? upstreams : [],
    };
  }
  return {
    upstreams,
    always: [...inner.always, ...(login === "no" ? inner.callerDependent : [])],
    callerDependent: login === "caller" ? inner.callerDependent : [],
  };
};

const summarizeActions = () => {
  const files = new Map<string, string>();
  for (const file of new Bun.Glob(
    ".github/actions/*/action.{yml,yaml}",
  ).scanSync({ cwd: ROOT })) {
    files.set(file.split("/").at(2) ?? "", file);
  }
  const summaries = new Map<string, ActionSummary>();
  const summarize = (name: string, seen: Set<string>): ActionSummary => {
    const known = summaries.get(name);
    if (known) {
      return known;
    }
    const file = files.get(name);
    const summary: ActionSummary = {
      upstreams: [],
      always: [],
      callerDependent: [],
      logsOut: false,
      rows: [],
    };
    if (file === undefined || seen.has(name)) {
      return summary;
    }
    seen.add(name);
    const document = parse(file);
    const runs = isRecord(document) ? document["runs"] : undefined;
    let login: MirrorCaller["login"] = "caller";
    for (const [index, step] of steps(
      isRecord(runs) ? runs["steps"] : [],
    ).entries()) {
      if (isGhcrLogin(step)) {
        login = "yes";
      }
      const nested = actionName(text(step["uses"]));
      const inner = nested === undefined ? undefined : summarize(nested, seen);
      const run = text(step["run"]);
      if (DIRECT.test(run) || (inner !== undefined && inner.rows.length > 0)) {
        const exposed = exposure(login, run, inner);
        summary.rows.push({
          caller: `${file} > ${text(step["name"]) || `step ${index + 1}`}`,
          login,
          upstreams: join(exposed.upstreams),
          withoutLogin: join([...exposed.always, ...exposed.callerDependent]),
        });
        summary.upstreams.push(...exposed.upstreams);
        summary.always.push(...exposed.always);
        summary.callerDependent.push(...exposed.callerDependent);
      }
      if (logsOut(step) || inner?.logsOut) {
        summary.logsOut = true;
        login = "no";
      }
    }
    summaries.set(name, summary);
    return summary;
  };
  for (const name of files.keys()) {
    summarize(name, new Set());
  }
  return summaries;
};

export const discoverMirrorCallers = () => {
  const actions = summarizeActions();
  const rows: MirrorCaller[] = [...actions.values()].flatMap(
    (summary) => summary.rows,
  );
  const mergeGroupRows: MirrorCaller[] = [];
  const workflows = new Map<string, Record<string, unknown>>();
  for (const file of new Bun.Glob(".github/workflows/*.{yml,yaml}").scanSync({
    cwd: ROOT,
  })) {
    const workflow = parse(file);
    if (isRecord(workflow) && isRecord(workflow["jobs"])) {
      workflows.set(file, workflow);
    }
  }
  // A reusable workflow called from a merge-group run runs as merge_group.
  const mergeGroupFiles = new Set(
    [...workflows].flatMap(([file, workflow]) => {
      const triggers = workflow["on"];
      return (isRecord(triggers) && "merge_group" in triggers) ||
        (Array.isArray(triggers) && triggers.includes("merge_group"))
        ? [file]
        : [];
    }),
  );
  for (let grew = true; grew;) {
    grew = false;
    for (const file of [...mergeGroupFiles]) {
      const jobs = workflows.get(file)?.["jobs"];
      for (const definition of Object.values(isRecord(jobs) ? jobs : {})) {
        const called = isRecord(definition)
          ? /^\.\/(\.github\/workflows\/[^@]+)$/u
              .exec(text(definition["uses"]))
              ?.at(1)
          : undefined;
        if (called !== undefined && !mergeGroupFiles.has(called)) {
          mergeGroupFiles.add(called);
          grew = true;
        }
      }
    }
  }
  for (const [file, workflow] of workflows) {
    const mergeGroup = mergeGroupFiles.has(file);
    const jobs = isRecord(workflow["jobs"]) ? workflow["jobs"] : {};
    for (const [job, definition] of Object.entries(jobs)) {
      if (!isRecord(definition)) {
        continue;
      }
      let login: MirrorCaller["login"] = "no";
      for (const [index, step] of steps(definition["steps"]).entries()) {
        if (isGhcrLogin(step)) {
          login = "yes";
        }
        const name = actionName(text(step["uses"]));
        const inner = name === undefined ? undefined : actions.get(name);
        const run = text(step["run"]);
        if (
          DIRECT.test(run) ||
          (inner !== undefined && inner.rows.length > 0)
        ) {
          const exposed = exposure(login, run, inner);
          const row: MirrorCaller = {
            caller: `${file} > ${job} > ${text(step["name"]) || `step ${index + 1}`}`,
            login,
            upstreams: join(exposed.upstreams),
            withoutLogin: join([...exposed.always, ...exposed.callerDependent]),
          };
          rows.push(row);
          if (mergeGroup) {
            mergeGroupRows.push(row);
          }
        }
        if (logsOut(step) || inner?.logsOut) {
          login = "no";
        }
      }
    }
  }
  const sort = (list: MirrorCaller[]) =>
    // Callers are paths: code-point order, not a locale's.
    list.toSorted((left, right) =>
      left.caller < right.caller ? -1 : Number(left.caller > right.caller),
    );
  return { rows: sort(rows), mergeGroupRows: sort(mergeGroupRows) };
};

if (import.meta.main) {
  const { rows } = discoverMirrorCallers();
  if (process.argv.includes("--markdown")) {
    const lines = rows.map(
      ({ caller, login, upstreams, withoutLogin }) =>
        `| \`${caller}\` | ${login} | ${upstreams} | ${withoutLogin || "none"} |`,
    );
    process.stdout.write(
      `| Caller | GHCR login before it | Upstreams | Resolved without login |\n| --- | --- | --- | --- |\n${lines.join("\n")}\n`,
    );
  } else {
    process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
  }
}
