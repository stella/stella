import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { dockerfileImages, inventoryEntry } from "./ci-service-images";
import mirrorImages from "./ci-service-images.json" with { type: "json" };

/**
 * Documentation of every workflow step, composite action step and shell
 * script that reaches the CI mirror lookup (scripts/ci-service-images.ts
 * resolution modes or run-in-image.sh), with the registry login state before
 * it and the declared upstreams it can resolve. The resolver itself decides
 * at run time whether a failed lookup fails the run; this table is checked
 * against its `ci-mirror-lookup` log lines, not relied on for safety.
 * scripts/ci-mirror-callers.json is the reviewed copy.
 */
export type MirrorCaller = {
  caller: string;
  /**
   * The GHCR login before the step: "yes", "conditional" (the login step may
   * be skipped or may fail), "no", or "caller" (decided by whoever runs the
   * action or script).
   */
  login: "yes" | "conditional" | "no" | "caller";
  /** Declared upstreams the step can resolve; "unresolved" when a command cannot be read statically. */
  upstreams: string;
  /** Whether a merge group runs the step (directly or through a called workflow). */
  mergeGroup: boolean;
};

type Login = MirrorCaller["login"];
type Step = Record<string, unknown>;
type Summary = { upstreams: string[]; logsOut: boolean; rows: MirrorCaller[] };

const ROOT = path.resolve(import.meta.dir, "..");
const RESOLVER =
  /ci-service-images\.ts["']?\s+--(?:image|resolve|compose|build-contexts|build|pull)\b|run-in-image\.sh/u;
const SCRIPT_REFERENCE = /[\w$./{}-]*?((?:scripts|\.github)\/[\w./-]+\.sh)\b/gu;
// The browser wrapper resolves only the pinned browser image (counted where it
// is run), so it is not traced as a script.
const BROWSER_WRAPPER = ".github/actions/setup-playwright/run-in-image.sh";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown) => (typeof value === "string" ? value : "");
const steps = (value: unknown): Step[] =>
  Array.isArray(value) ? value.filter(isRecord) : [];
const isFile = (file: string) =>
  existsSync(path.join(ROOT, file)) && statSync(path.join(ROOT, file)).isFile();
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf-8");
const parse = (file: string): unknown => Bun.YAML.parse(read(file));
const join = (values: Iterable<string>) =>
  [...new Set(values)].toSorted().join(", ");

/** A repository path from an argument such as "$repo_root/docker-compose.yml". */
const repositoryPath = (argument: string) => {
  const stripped = argument
    .replace(/^["']|["']$/gu, "")
    .replace(/^(?:\$\{?[\w.]+\}?\/|\$\{\{[^}]+\}\}\/)+/u, "")
    .replace(/^\.workflow-tooling\//u, "");
  return !stripped.includes("$") && isFile(stripped) ? stripped : undefined;
};

const upstreamOf = (reference: string) => inventoryEntry(reference)?.upstream;

// An image outside the inventory is never looked up in the mirror.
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
    const built = dockerfile
      ? path.join(path.dirname(file), context, dockerfile)
      : undefined;
    return [
      ...(declared === undefined ? [] : [declared]),
      ...(built !== undefined && isFile(built)
        ? dockerfileUpstreams(built)
        : []),
    ];
  });
};

/** The declared upstreams one command line can resolve. */
const commandUpstreams = (command: string): string[] => {
  const found: string[] = [];
  if (command.includes("run-in-image.sh")) {
    found.push(
      upstreamOf(read(".github/actions/setup-playwright/image.txt").trim()) ??
        "undeclared",
    );
  }
  if (/ci-service-images\.ts["']?\s+--resolve\b/u.test(command)) {
    found.push(...mirrorImages.map(({ upstream }) => upstream));
  }
  for (const match of command.matchAll(
    /ci-service-images\.ts["']?\s+--(compose|image|pull|build-contexts|build)\s+(\S+)/gu,
  )) {
    const mode = match[1] ?? "";
    const argument = match[2] ?? "";
    if (mode === "image") {
      const reference = argument.replace(/^["']|["')]+$/gu, "");
      // An image outside the inventory is never looked up in the mirror.
      const declared = reference.includes("$")
        ? "unresolved"
        : upstreamOf(reference);
      if (declared !== undefined) {
        found.push(declared);
      }
      continue;
    }
    const file = repositoryPath(argument);
    if (file === undefined) {
      found.push("unresolved");
    } else {
      found.push(
        ...(mode === "compose"
          ? composeUpstreams(file)
          : dockerfileUpstreams(file)),
      );
    }
  }
  return found;
};

const isGhcrLogin = (step: Step) => {
  const uses = text(step["uses"]);
  const options = isRecord(step["with"]) ? step["with"] : {};
  return (
    (uses.startsWith("docker/login-action@") ||
      uses.endsWith("/.github/actions/docker-login")) &&
    text(options["registry"]) === "ghcr.io"
  );
};
const loginAfter = (step: Step): Login =>
  step["if"] === undefined && step["continue-on-error"] === undefined
    ? "yes"
    : "conditional";
const logsOut = (body: string) =>
  /docker logout ghcr\.io|run-in-image\.sh/u.test(body);

const localAction = (uses: string) => {
  const directory = /^[.$]\/(.+?)\/?$/u.exec(uses)?.at(1);
  if (directory === undefined) {
    return undefined;
  }
  return ["action.yml", "action.yaml"]
    .map((name) => path.join(directory, name))
    .find(isFile);
};

export const discoverMirrorCallers = () => {
  const rows: MirrorCaller[] = [];
  const scripts = new Map<string, Summary>();
  const actions = new Map<string, Summary>();

  // A shell script is a caller when it, or a script it runs, resolves.
  const summarizeScript = (file: string, seen: Set<string>): Summary => {
    const known = scripts.get(file);
    if (known !== undefined) {
      return known;
    }
    const summary: Summary = { upstreams: [], logsOut: false, rows: [] };
    if (seen.has(file)) {
      return summary;
    }
    seen.add(file);
    const body = read(file);
    for (const line of body.split("\n")) {
      if (RESOLVER.test(line)) {
        summary.upstreams.push(...commandUpstreams(line));
      }
      for (const match of line.matchAll(SCRIPT_REFERENCE)) {
        const nested = match[1] ?? "";
        if (nested !== file && nested !== BROWSER_WRAPPER && isFile(nested)) {
          const inner = summarizeScript(nested, seen);
          summary.upstreams.push(...inner.upstreams);
          summary.logsOut ||= inner.logsOut;
        }
      }
    }
    summary.logsOut ||= logsOut(body);
    if (summary.upstreams.length > 0) {
      summary.rows.push({
        caller: file,
        login: "caller",
        upstreams: join(summary.upstreams),
        mergeGroup: false,
      });
    }
    scripts.set(file, summary);
    return summary;
  };

  /** What one step reaches: its own command, scripts it runs, or an action. */
  const reach = (step: Step, seen: Set<string>) => {
    const run = text(step["run"]);
    const upstreams = RESOLVER.test(run) ? commandUpstreams(run) : [];
    let stepLogsOut = logsOut(run);
    for (const match of run.matchAll(SCRIPT_REFERENCE)) {
      const file = match[1] ?? "";
      if (file !== BROWSER_WRAPPER && isFile(file)) {
        const inner = summarizeScript(file, new Set());
        upstreams.push(...inner.upstreams);
        stepLogsOut ||= inner.logsOut;
      }
    }
    const action = localAction(text(step["uses"]));
    if (action !== undefined) {
      const inner = summarizeAction(action, seen);
      upstreams.push(...inner.upstreams);
      stepLogsOut ||= inner.logsOut;
    }
    return { upstreams, logsOut: stepLogsOut };
  };

  const summarizeAction = (file: string, seen: Set<string>): Summary => {
    const known = actions.get(file);
    if (known !== undefined) {
      return known;
    }
    const summary: Summary = { upstreams: [], logsOut: false, rows: [] };
    if (seen.has(file)) {
      return summary;
    }
    seen.add(file);
    const document = parse(file);
    const runs = isRecord(document) ? document["runs"] : undefined;
    let login: Login = "caller";
    for (const [index, step] of steps(
      isRecord(runs) ? runs["steps"] : [],
    ).entries()) {
      if (isGhcrLogin(step)) {
        login = loginAfter(step);
      }
      const reached = reach(step, seen);
      if (reached.upstreams.length > 0) {
        summary.rows.push({
          caller: `${file} > ${text(step["name"]) || `step ${index + 1}`}`,
          login,
          upstreams: join(reached.upstreams),
          mergeGroup: false,
        });
        summary.upstreams.push(...reached.upstreams);
      }
      if (reached.logsOut) {
        summary.logsOut = true;
        login = "no";
      }
    }
    actions.set(file, summary);
    return summary;
  };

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
    const jobs = isRecord(workflow["jobs"]) ? workflow["jobs"] : {};
    for (const [job, definition] of Object.entries(jobs)) {
      if (!isRecord(definition)) {
        continue;
      }
      let login: Login = "no";
      for (const [index, step] of steps(definition["steps"]).entries()) {
        if (isGhcrLogin(step)) {
          login = loginAfter(step);
        }
        const reached = reach(step, new Set());
        if (reached.upstreams.length > 0) {
          rows.push({
            caller: `${file} > ${job} > ${text(step["name"]) || `step ${index + 1}`}`,
            login,
            upstreams: join(reached.upstreams),
            mergeGroup: mergeGroupFiles.has(file),
          });
        }
        if (reached.logsOut) {
          login = "no";
        }
      }
    }
  }
  rows.push(
    ...[...actions.values(), ...scripts.values()].flatMap(
      (summary) => summary.rows,
    ),
  );
  // Callers are paths: code-point order, not a locale's.
  return rows.toSorted((left, right) =>
    left.caller < right.caller ? -1 : Number(left.caller > right.caller),
  );
};

if (import.meta.main) {
  const rows = discoverMirrorCallers();
  if (process.argv.includes("--markdown")) {
    const lines = rows.map(
      ({ caller, login, upstreams, mergeGroup }) =>
        `| \`${caller}\` | ${login} | ${upstreams} | ${mergeGroup ? "yes" : "no"} |`,
    );
    process.stdout.write(
      `| Caller | GHCR login before it | Upstreams | Merge group |\n| --- | --- | --- | --- |\n${lines.join("\n")}\n`,
    );
  } else {
    process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
  }
}
