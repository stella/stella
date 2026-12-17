#!/usr/bin/env bun
import { panic, Result, TaggedError } from "better-result";
import { randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, Socket } from "node:net";
import path from "node:path";

import { sha256Hex as hashSha256Hex } from "@stll/sha256/bun";
import { Temporal } from "@stll/time";

import { isSealTrusted, parseSealStatus } from "./agent-evidence";
import { childExitStatus } from "./child-exit-status";
import {
  dockerCommand,
  DockerEndpointError,
  type DockerTarget,
  resolveDockerTarget,
  resolveInstalledDevDockerKeeper,
} from "./dev-docker";
import { dockerKeeperCommand, ensureDockerKeeper } from "./dev-docker-keeper";
import { decideHostAdmission, probeHostFileUsage } from "./dev-host-admission";
import {
  type DevProcessGroupError,
  spawnDevProcess,
  stopDevProcessGroups,
} from "./dev-process-groups";
import { pollHttpStartup, startupOutput, startupWatch } from "./dev-readiness";
import {
  DEFAULT_INFRA_PORTS,
  DEFAULT_PORTS,
  type DevMode,
  type InfraOffsetSetting,
  MAX_PORT_OFFSET,
  readDevRunnerConfig,
} from "./dev-runner-config";
import {
  DEV_OWNER_PID_ENV,
  devStatePath,
  isPidAlive,
  parseOwnerPid,
  readOrCreateDevContentEncryptionKey,
  removeDevRuntime,
  SEAL_FILE,
  stackShutdownReason,
  writeDevRuntime,
} from "./dev-runtime";
import { formatErrorChain } from "./error-chain";
import { LOCAL_DATABASE_GATE_ENV } from "./local-database-gate";

const ENV_FILE_SPECS = [
  {
    example: "apps/api/.env.example",
    path: "apps/api/.env",
  },
  {
    example: "apps/web/.env.example",
    path: "apps/web/.env",
  },
] as const;
const PORT_PROBE_HOSTS = ["127.0.0.1", "0.0.0.0"] as const;
const DEFAULT_HTTP_PROBE_TIMEOUT_MS = 1500;
const DEFAULT_OPEN_BROWSER_TIMEOUT_MS = 5000;
const SHARED_DOCKER_PROJECT_BASE = "stella-dev";
const SHARED_DOCKER_HEALTHY_SERVICES = [
  "postgres",
  "valkey",
  "rustfs",
  "gotenberg",
] as const;
const SHARED_DOCKER_COMPLETED_SERVICES = ["rustfs-setup"] as const;
const DOCKER_PROJECT_WORKTREE_HASH_LENGTH = 12;
const STELLA_DOCKER_PROJECT_PATTERN =
  /^stella-dev(?:-(?<offset>\d+)(?:-(?<worktreeHash>[a-f0-9]{12}))?)?$/u;
const LEGACY_OBJECT_STORE_SERVICE = "minio";
const RUSTFS_S3_DEV_ACCESS_KEY = "stella-rustfs-dev";
const RUSTFS_S3_DEV_SECRET_KEY = "stella-rustfs-dev-secret";
export const MAX_HASH_OFFSET = 400;
const PORT_SEARCH_LIMIT = 2000;
// The web app renders via TanStack Start SSR (root document from __root.tsx),
// which mounts into <body> directly — there is no `<div id="app">` SPA mount.
// Match the shell's stable prepaint-init script, not the user-facing <title>
// (which can change with branding), so readiness reflects a real rendered shell.
const WEB_HTML_MARKER = 'src="/prepaint-init.js"';

export type InfraPorts = {
  gotenberg: number;
  postgres: number;
  rustfs: number;
  rustfsConsole: number;
  valkey: number;
};

export type OffsetConfig = {
  devInstance: string | undefined;
  isWorktree: boolean;
  portOffset: number | undefined;
  worktreePath: string;
};

export type ResolvedOffset = {
  offset: number;
  source: string;
};

export type DevPorts = {
  api: number;
  desktopBridge: number;
  desktopView: number;
  web: number;
};

type GitContext = {
  canonicalRoot: string;
  commonGitDir: string;
  currentRoot: string;
  isWorktree: boolean;
  mainRoot: string;
};

type Step = {
  cmd: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  label: string;
};

type RunningStep = Step & {
  output: ReturnType<typeof startupOutput>;
  child: Bun.Subprocess;
};

type HttpReadinessCheck = {
  label: string;
  stallMs?: number;
  url: string;
  validate: (
    response: Response,
    bodyText: string,
  ) => Promise<string | undefined> | string | undefined;
};

export type DockerComposeServiceStatus = {
  exitCode: number | undefined;
  health: string | undefined;
  service: string;
  state: string;
};

type PersistentSteps = {
  primary: Step[];
  secondary: Step[];
};

type ReadinessChecks = {
  primary: HttpReadinessCheck[];
  secondary: HttpReadinessCheck[];
};

type CheckReusableApiPort = (apiPort: number) => Promise<boolean>;

const modeIncludesApi = (mode: DevMode) =>
  mode === "dev" || mode === "dev:api" || mode === "dev:desktop";

const modeIncludesDesktop = (mode: DevMode) => mode === "dev:desktop";

const modeIncludesWeb = (mode: DevMode) =>
  mode === "dev" || mode === "dev:web" || mode === "dev:desktop";

const hashSeed = (seed: string) => {
  let hash = 0;

  for (const char of seed) {
    const codePoint = char.codePointAt(0) ?? 0;
    hash = (hash * 33 + codePoint) % Number.MAX_SAFE_INTEGER;
  }

  return hash;
};

const resolveCommandPath = (command: string) => Bun.which(command) ?? command;

const resolveMaybeRelativePath = (cwd: string, value: string) =>
  path.isAbsolute(value) ? value : path.resolve(cwd, value);

const validateOffset = (offset: number, source: string) => {
  if (!Number.isInteger(offset) || offset < 0 || offset > MAX_PORT_OFFSET) {
    panic(
      `${source} must be an integer between 0 and ${String(MAX_PORT_OFFSET)}`,
    );
  }
};

export const resolveOffset = ({
  devInstance,
  isWorktree,
  portOffset,
  worktreePath,
}: OffsetConfig): ResolvedOffset => {
  if (portOffset !== undefined) {
    validateOffset(portOffset, "STELLA_PORT_OFFSET");

    return {
      offset: portOffset,
      source: `STELLA_PORT_OFFSET=${String(portOffset)}`,
    };
  }

  const configuredInstance = devInstance?.trim();
  if (configuredInstance) {
    if (/^\d+$/u.test(configuredInstance)) {
      const resolvedOffset = Number.parseInt(configuredInstance, 10);
      validateOffset(resolvedOffset, "numeric STELLA_DEV_INSTANCE");

      return {
        offset: resolvedOffset,
        source: `numeric STELLA_DEV_INSTANCE=${configuredInstance}`,
      };
    }

    return {
      offset: (hashSeed(configuredInstance) % MAX_HASH_OFFSET) + 1,
      source: `hashed STELLA_DEV_INSTANCE=${configuredInstance}`,
    };
  }

  if (!isWorktree) {
    return {
      offset: 0,
      source: "default ports",
    };
  }

  // The seed is the worktree's canonical path, never the branch: a checkout
  // switching branches must keep the ports its running stack and its
  // port-pinned local state (Better Auth OAuth resource policies, cookies)
  // were set up on.
  return {
    offset: (hashSeed(worktreePath) % MAX_HASH_OFFSET) + 1,
    source: `hashed worktree path=${worktreePath}`,
  };
};

export const infraPortsForOffset = (offset: number): InfraPorts => ({
  gotenberg: DEFAULT_INFRA_PORTS.gotenberg + offset,
  postgres: DEFAULT_INFRA_PORTS.postgres + offset,
  rustfs: DEFAULT_INFRA_PORTS.rustfs + offset,
  rustfsConsole: DEFAULT_INFRA_PORTS.rustfsConsole + offset,
  valkey: DEFAULT_INFRA_PORTS.valkey + offset,
});

const legacyDockerProjectName = (infraOffset: number) =>
  infraOffset === 0
    ? SHARED_DOCKER_PROJECT_BASE
    : `${SHARED_DOCKER_PROJECT_BASE}-${String(infraOffset)}`;

const worktreeProjectHash = (worktreePath: string) =>
  hashSha256Hex(worktreePath).slice(0, DOCKER_PROJECT_WORKTREE_HASH_LENGTH);

export const dockerProjectName = ({
  infraOffset,
  isWorktree,
  worktreePath,
}: {
  infraOffset: number;
  isWorktree: boolean;
  worktreePath: string;
}) => {
  if (!isWorktree) {
    return legacyDockerProjectName(infraOffset);
  }

  return `${SHARED_DOCKER_PROJECT_BASE}-${String(infraOffset)}-${worktreeProjectHash(worktreePath)}`;
};

type StellaDockerProject = {
  offset: number;
  worktreeHash: string | undefined;
};

export const parseStellaDockerProject = (
  name: string,
): StellaDockerProject | undefined => {
  const match = STELLA_DOCKER_PROJECT_PATTERN.exec(name);
  if (!match) {
    return undefined;
  }
  const offset = match.groups?.["offset"];
  return {
    offset: offset === undefined ? 0 : Number.parseInt(offset, 10),
    worktreeHash: match.groups?.["worktreeHash"],
  };
};

// Automatic infrastructure offsets sit on one grid. No difference between two
// default infrastructure ports is a multiple of the stride (see the invariant
// test), so two grid offsets never publish the same host port. The grid stays
// above the application port ranges and below the macOS ephemeral range.
export const AUTO_INFRA_OFFSET_GRID = {
  base: 10_000,
  slots: 2000,
  stride: 10,
} as const;

type ResolveAutoInfraOffsetOptions = {
  isPortFree: (port: number) => Promise<boolean>;
  // Compose project names seen on this Docker engine, from containers and
  // volumes alike: a stopped stack keeps its volumes and so its offset.
  knownProjects: readonly string[];
  reservedPorts: readonly number[];
  worktreePath: string;
};

export const resolveAutoInfraOffset = async ({
  isPortFree,
  knownProjects,
  reservedPorts,
  worktreePath,
}: ResolveAutoInfraOffsetOptions): Promise<ResolvedOffset> => {
  const ownHash = worktreeProjectHash(worktreePath);
  const projects = knownProjects.flatMap((name) => {
    const project = parseStellaDockerProject(name);
    return project ? [project] : [];
  });

  // The worktree's own project is its recorded assignment: reusing it keeps
  // the database this checkout already migrated and seeded.
  const ownOffset = projects
    .filter((project) => project.worktreeHash === ownHash)
    .map((project) => project.offset)
    .toSorted((left, right) => left - right)
    .at(0);
  if (ownOffset !== undefined) {
    return { offset: ownOffset, source: "this worktree's Docker project" };
  }

  const occupied = new Set(reservedPorts);
  for (const project of projects) {
    for (const port of sharedInfraPortList(
      infraPortsForOffset(project.offset),
    )) {
      occupied.add(port);
    }
  }

  const { base, slots, stride } = AUTO_INFRA_OFFSET_GRID;
  const firstSlot = hashSeed(worktreePath) % slots;
  for (let attempt = 0; attempt < slots; attempt++) {
    const offset = base + ((firstSlot + attempt) % slots) * stride;
    const ports = sharedInfraPortList(infraPortsForOffset(offset));
    if (ports.some((port) => occupied.has(port))) {
      continue;
    }
    const free = await Promise.all(ports.map(isPortFree));
    if (free.every(Boolean)) {
      return {
        offset,
        source:
          attempt === 0
            ? "hashed worktree path"
            : "hashed worktree path; adjusted for free ports",
      };
    }
  }

  return panic("No automatic infrastructure offset has free ports");
};

export const portsForOffset = (offset: number): DevPorts => ({
  api: DEFAULT_PORTS.api + offset,
  desktopBridge: DEFAULT_PORTS.desktopBridge + offset,
  desktopView: DEFAULT_PORTS.desktopView + offset,
  web: DEFAULT_PORTS.web + offset,
});

export const requiredPortsForMode = (
  mode: DevMode,
  ports: DevPorts,
): number[] => {
  const requiredPorts: number[] = [];

  if (modeIncludesApi(mode)) {
    requiredPorts.push(ports.api);
  }

  if (modeIncludesWeb(mode)) {
    requiredPorts.push(ports.web);
  }

  if (modeIncludesDesktop(mode)) {
    requiredPorts.push(ports.desktopView, ports.desktopBridge);
  }

  return requiredPorts;
};

const canListenOnHost = async (port: number, host: string) =>
  await new Promise<boolean>((resolve) => {
    const server = createServer();
    server.unref();

    const finish = (result: boolean) => {
      server.removeAllListeners();
      resolve(result);
    };

    server.once("error", () => {
      try {
        server.close();
      } catch {
        // Best-effort cleanup only; the probe already failed.
      }
      finish(false);
    });

    server.listen(port, host, () => {
      server.close(() => {
        finish(true);
      });
    });
  });

export const checkPortAvailabilityOnHosts = async (
  port: number,
  hosts: readonly string[] = PORT_PROBE_HOSTS,
  checkPort = canListenOnHost,
) => {
  for (const host of hosts) {
    if (!(await checkPort(port, host))) {
      return false;
    }
  }

  return true;
};

// A probe reports why it failed, not just that it did: Docker Desktop's port
// forwarder can reset one published port while the container still reports
// healthy, and only the per-service error makes that visible.
type ProbeOutcome = { error: string; status: "failed" } | { status: "ok" };

const describeProbeError = (error: unknown) => {
  if (!(error instanceof Error)) {
    return String(error);
  }

  return error.name === "TimeoutError" ? "timeout" : error.message;
};

const connectToPort = async ({
  host = "127.0.0.1",
  port,
  timeoutMs = 750,
}: {
  host?: string;
  port: number;
  timeoutMs?: number;
}) =>
  await new Promise<ProbeOutcome>((resolve) => {
    const socket = new Socket();

    const finish = (outcome: ProbeOutcome) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(outcome);
    };

    socket.once("connect", () => {
      finish({ status: "ok" });
    });

    socket.once("error", (error: Error) => {
      finish({ error: error.message, status: "failed" });
    });

    socket.setTimeout(timeoutMs, () => {
      finish({ error: "timeout", status: "failed" });
    });

    socket.connect(port, host);
  });

const probeHttpHealth = async (url: string): Promise<ProbeOutcome> => {
  try {
    const response = await fetch(url, {
      method: "GET",
      signal: AbortSignal.timeout(DEFAULT_HTTP_PROBE_TIMEOUT_MS),
    });

    return response.ok
      ? { status: "ok" }
      : { error: `HTTP ${String(response.status)}`, status: "failed" };
  } catch (error) {
    return { error: describeProbeError(error), status: "failed" };
  }
};

const readJson = (bodyText: string): unknown => {
  try {
    const parsed: unknown = JSON.parse(bodyText);
    return parsed;
  } catch {
    return null;
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

export type SharedDockerService =
  (typeof SHARED_DOCKER_HEALTHY_SERVICES)[number];

export type SharedServiceProbe = ProbeOutcome & {
  service: SharedDockerService;
};

const probeSharedDockerServices = async (
  infraPorts: InfraPorts,
): Promise<SharedServiceProbe[]> => {
  const probes = {
    gotenberg: probeHttpHealth(
      `http://127.0.0.1:${String(infraPorts.gotenberg)}/health`,
    ),
    postgres: connectToPort({ port: infraPorts.postgres }),
    rustfs: probeHttpHealth(
      `http://127.0.0.1:${String(infraPorts.rustfs)}/health`,
    ),
    valkey: connectToPort({ port: infraPorts.valkey }),
  } satisfies Record<SharedDockerService, Promise<ProbeOutcome>>;

  return await Promise.all(
    SHARED_DOCKER_HEALTHY_SERVICES.map(async (service) => ({
      service,
      ...(await probes[service]),
    })),
  );
};

export const describeFailedProbes = (
  probes: readonly SharedServiceProbe[],
): string[] => {
  const failures: string[] = [];

  for (const probe of probes) {
    if (probe.status === "failed") {
      failures.push(`${probe.service}: ${probe.error}`);
    }
  }

  return failures;
};

const isHealthyApiPort = async (port: number) => {
  let outcome: "healthy" | "unhealthy" | "unreachable";
  try {
    const response = await fetch(`${apiUrlForPort(port)}/health`, {
      method: "GET",
      signal: AbortSignal.timeout(DEFAULT_HTTP_PROBE_TIMEOUT_MS),
    });
    const bodyText = await response.text();
    outcome =
      validateApiHealth(response, bodyText) === undefined
        ? "healthy"
        : "unhealthy";
  } catch {
    outcome = "unreachable";
  }
  return outcome === "healthy";
};

const sharedInfraPortList = (infraPorts: InfraPorts) => [
  infraPorts.postgres,
  infraPorts.valkey,
  infraPorts.rustfs,
  infraPorts.rustfsConsole,
  infraPorts.gotenberg,
];

const areSharedDockerPortsFree = async (infraPorts: InfraPorts) => {
  const availability = await Promise.all(
    sharedInfraPortList(infraPorts).map(
      async (port) => await checkPortAvailabilityOnHosts(port),
    ),
  );

  return availability.every(Boolean);
};

export type ForeignPortOwner = {
  composeProject: string;
  containerName: string;
  hostPort: number;
};

export const parseForeignPortOwners = ({
  expectedProject,
  output,
  sharedPorts,
}: {
  expectedProject: string;
  output: string;
  sharedPorts: readonly number[];
}): ForeignPortOwner[] => {
  const portSet = new Set(sharedPorts);
  const foreign: ForeignPortOwner[] = [];

  for (const line of output.split("\n")) {
    if (!line) {
      continue;
    }
    const [containerName, composeProject, portsField] = line.split("\t");
    if (!containerName || composeProject === expectedProject) {
      continue;
    }

    const seen = new Set<number>();
    for (const match of (portsField ?? "").matchAll(/:(?<hostPort>\d+)->/gu)) {
      const hostPort = Number.parseInt(match.groups?.["hostPort"] ?? "", 10);
      if (
        Number.isNaN(hostPort) ||
        !portSet.has(hostPort) ||
        seen.has(hostPort)
      ) {
        continue;
      }
      seen.add(hostPort);
      foreign.push({
        composeProject: composeProject ?? "",
        containerName,
        hostPort,
      });
    }
  }

  return foreign;
};

const findForeignContainersOnSharedPorts = ({
  dockerTarget,
  dockerProject,
  infraPorts,
  rootDir,
}: {
  dockerTarget: DockerTarget;
  dockerProject: string;
  infraPorts: InfraPorts;
  rootDir: string;
}) =>
  parseForeignPortOwners({
    expectedProject: dockerProject,
    output: runCommandText({
      ...dockerCommand(dockerTarget, [
        "ps",
        "--format",
        '{{.Names}}\t{{.Label "com.docker.compose.project"}}\t{{.Ports}}',
      ]),
      cwd: rootDir,
    }),
    sharedPorts: sharedInfraPortList(infraPorts),
  });

const dockerComposeEnv = (
  dockerTarget: DockerTarget,
  infraPorts: InfraPorts,
) => ({
  ...dockerTarget.env,
  STELLA_GOTENBERG_HOST_PORT: String(infraPorts.gotenberg),
  STELLA_PG_HOST_PORT: String(infraPorts.postgres),
  STELLA_RUSTFS_CONSOLE_PORT: String(infraPorts.rustfsConsole),
  STELLA_RUSTFS_HOST_PORT: String(infraPorts.rustfs),
  STELLA_VALKEY_HOST_PORT: String(infraPorts.valkey),
});

const DOCKER_SERVICES_POLL_INTERVAL_MS = 500;
const SHARED_DOCKER_SERVICES = [
  ...SHARED_DOCKER_HEALTHY_SERVICES,
  ...SHARED_DOCKER_COMPLETED_SERVICES,
];

const stringField = (record: Record<string, unknown>, key: string) => {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
};

const numberField = (record: Record<string, unknown>, key: string) => {
  const value = record[key];
  if (typeof value === "number") {
    return value;
  }
  if (typeof value !== "string") {
    return undefined;
  }

  const parsed = Number.parseInt(value, 10);
  return Number.isNaN(parsed) ? undefined : parsed;
};

const normalizeComposeServiceStatus = (
  value: unknown,
): DockerComposeServiceStatus | null => {
  if (!isRecord(value)) {
    return null;
  }

  const service = stringField(value, "Service");
  if (!service) {
    return null;
  }

  return {
    exitCode: numberField(value, "ExitCode"),
    health: stringField(value, "Health"),
    service,
    state: stringField(value, "State") ?? "",
  };
};

export const hasLegacyObjectStoreService = (
  statuses: readonly DockerComposeServiceStatus[],
) => statuses.some(({ service }) => service === LEGACY_OBJECT_STORE_SERVICE);

export const parseDockerComposePsJson = (output: string) => {
  const trimmed = output.trim();
  if (!trimmed) {
    return [];
  }

  const parsed = readJson(trimmed);
  if (Array.isArray(parsed)) {
    const statuses: DockerComposeServiceStatus[] = [];
    for (const value of parsed) {
      const status = normalizeComposeServiceStatus(value);
      if (status) {
        statuses.push(status);
      }
    }
    return statuses;
  }

  const statuses: DockerComposeServiceStatus[] = [];
  for (const line of trimmed.split(/\r?\n/u)) {
    const status = normalizeComposeServiceStatus(readJson(line));
    if (status) {
      statuses.push(status);
    }
  }

  return statuses;
};

const statusByService = (statuses: readonly DockerComposeServiceStatus[]) => {
  const statusMap = new Map<string, DockerComposeServiceStatus>();
  for (const status of statuses) {
    statusMap.set(status.service, status);
  }
  return statusMap;
};

export const pendingDockerServices = (
  statuses: readonly DockerComposeServiceStatus[],
) => {
  const byName = statusByService(statuses);
  return SHARED_DOCKER_SERVICES.flatMap((service) => {
    const status = byName.get(service);
    const completed = SHARED_DOCKER_COMPLETED_SERVICES.some(
      (name) => name === service,
    );
    // Compose cannot start the one-shot until RustFS reports healthy.
    if (
      service === "rustfs-setup" &&
      (!status || status.state === "created") &&
      byName.get("rustfs")?.health !== "healthy"
    ) {
      return [];
    }
    if (!status) {
      return [{ service, detail: "status is missing", failed: false }];
    }
    const { state, health, exitCode } = status;
    if (
      completed
        ? state === "exited" && exitCode === 0
        : state === "running" && health === "healthy"
    ) {
      return [];
    }
    if (state === "exited") {
      return [
        {
          service,
          detail: `exited with code ${String(exitCode ?? "unknown")}`,
          failed: true,
        },
      ];
    }
    // A health check can recover during cold initialization.
    const failed = state === "dead";
    if (completed && !failed) {
      return [
        {
          service,
          detail: `has not completed yet (state=${state || "unknown"})`,
          failed,
        },
      ];
    }
    if (state !== "running") {
      return [{ service, detail: `is ${state || "not running"}`, failed }];
    }
    return [
      {
        service,
        detail: `is ${health ? `health=${health}` : "not reporting health"}`,
        failed,
      },
    ];
  });
};

export const getSharedDockerServicesWaitFailure = (
  statuses: readonly DockerComposeServiceStatus[],
) => {
  const pending = pendingDockerServices(statuses).at(0);
  return pending ? `${pending.service} ${pending.detail}` : undefined;
};

type DockerComposeCommandOptions = {
  dockerTarget: DockerTarget;
  args: readonly string[];
  composeFile: string;
  dockerProject: string;
};

export const dockerComposeCommand = ({
  dockerTarget,
  args,
  composeFile,
  dockerProject,
}: DockerComposeCommandOptions) =>
  dockerCommand(dockerTarget, [
    "compose",
    "--project-name",
    dockerProject,
    "--file",
    composeFile,
    "--profile",
    "dev",
    ...args,
  ]);

export const projectsForDeletedWorktrees = ({
  output,
  pathExists = existsSync,
}: {
  output: string;
  pathExists?: (candidate: string) => boolean;
}) => {
  const ownershipByProject = parseDockerProjectOwnership(output);

  return [...ownershipByProject]
    .filter(
      ([, { complete, worktreePaths }]) =>
        complete &&
        worktreePaths.size > 0 &&
        [...worktreePaths].every((worktreePath) => !pathExists(worktreePath)),
    )
    .map(([name]) => name)
    .toSorted();
};

type DockerProjectOwnership = {
  complete: boolean;
  worktreePaths: Set<string>;
};

const parseDockerProjectOwnership = (output: string) => {
  const ownershipByProject = new Map<string, DockerProjectOwnership>();

  for (const line of output.split("\n")) {
    const [name, worktreePath] = line.split("\t");
    if (!name || !STELLA_DOCKER_PROJECT_PATTERN.test(name)) {
      continue;
    }

    const ownership = ownershipByProject.get(name) ?? {
      complete: true,
      worktreePaths: new Set<string>(),
    };
    if (worktreePath) {
      ownership.worktreePaths.add(worktreePath);
    } else {
      ownership.complete = false;
    }
    ownershipByProject.set(name, ownership);
  }

  return ownershipByProject;
};

export const dockerProjectBelongsToWorktree = ({
  dockerProject,
  output,
  worktreePaths,
}: {
  dockerProject: string;
  output: string;
  worktreePaths: readonly string[];
}) => {
  const ownership = parseDockerProjectOwnership(output).get(dockerProject);
  return (
    ownership?.complete === true &&
    ownership.worktreePaths.size === 1 &&
    worktreePaths.some((worktreePath) =>
      ownership.worktreePaths.has(worktreePath),
    )
  );
};

export const hasConflictingDockerOwner = ({
  dockerProject,
  initialOffset,
  output,
  resolvedOffset,
}: {
  dockerProject: string;
  initialOffset: number;
  output: string;
  resolvedOffset: number;
}) =>
  resolvedOffset !== initialOffset &&
  parseDockerProjectOwnership(output).has(dockerProject);

export const dockerComposeDownCommand = ({
  dockerTarget,
  composeFile,
  dockerProject,
}: {
  dockerTarget: DockerTarget;
  composeFile: string;
  dockerProject: string;
}) =>
  dockerComposeCommand({
    dockerTarget,
    args: ["down", "--remove-orphans"],
    composeFile,
    dockerProject,
  });

const readDockerComposeProjectOwnershipOutput = ({
  rootDir,
  dockerTarget,
}: {
  rootDir: string;
  dockerTarget: DockerTarget;
}) =>
  runCommandText({
    ...dockerCommand(dockerTarget, [
      "ps",
      "--all",
      "--format",
      '{{.Label "com.docker.compose.project"}}\t{{.Label "com.docker.compose.project.working_dir"}}',
    ]),
    cwd: rootDir,
  });

const stopDockerProject = ({
  dockerTarget,
  composeFile,
  dockerProject,
  rootDir,
}: {
  dockerTarget: DockerTarget;
  composeFile: string;
  dockerProject: string;
  rootDir: string;
}) => {
  runStep({
    ...dockerComposeDownCommand({
      dockerTarget,
      composeFile,
      dockerProject,
    }),
    cwd: rootDir,
    label: `Stopping Docker project ${dockerProject}`,
  });
};

const removeProjectsForDeletedWorktrees = ({
  dockerTarget,
  composeFile,
  ownershipOutput,
  rootDir,
}: {
  dockerTarget: DockerTarget;
  composeFile: string;
  ownershipOutput: string;
  rootDir: string;
}) => {
  const deletedWorktreeProjects = projectsForDeletedWorktrees({
    output: ownershipOutput,
  });

  for (const dockerProject of deletedWorktreeProjects) {
    stopDockerProject({
      dockerTarget,
      composeFile,
      dockerProject,
      rootDir,
    });
  }
};

const readSharedDockerServiceStatuses = ({
  dockerTarget,
  dockerProject,
  infraPorts,
  rootDir,
}: {
  dockerTarget: DockerTarget;
  dockerProject: string;
  infraPorts: InfraPorts;
  rootDir: string;
}) =>
  parseDockerComposePsJson(
    runCommandText({
      ...dockerComposeCommand({
        dockerTarget,
        args: ["ps", "--all", "--format", "json"],
        composeFile: path.resolve(rootDir, "docker-compose.yml"),
        dockerProject,
      }),
      cwd: rootDir,
      env: dockerComposeEnv(dockerTarget, infraPorts),
    }),
  );

const waitForSharedDockerServices = async ({
  dockerTarget,
  dockerProject,
  infraPorts,
  rootDir,
}: {
  dockerTarget: DockerTarget;
  dockerProject: string;
  infraPorts: InfraPorts;
  rootDir: string;
}) => {
  const monitors = new Map<
    string,
    {
      watch: ReturnType<typeof startupWatch>;
      lastRead: number;
      lastLine: string;
    }
  >();
  while (true) {
    const statuses = readSharedDockerServiceStatuses({
      dockerTarget,
      dockerProject,
      infraPorts,
      rootDir,
    });
    const pending = pendingDockerServices(statuses);
    if (pending.length === 0) {
      return;
    }
    for (const { service, detail, failed } of pending) {
      const monitor = monitors.get(service) ?? {
        watch: startupWatch(() => performance.now()),
        lastRead: -Infinity,
        lastLine: "",
      };
      monitors.set(service, monitor);
      // Sample only pending services. Healthy siblings generate unrelated traffic.
      if (failed || performance.now() - monitor.lastRead >= 10_000) {
        monitor.lastRead = performance.now();
        const logs = dockerComposeCommand({
          dockerTarget,
          args: ["logs", "--no-color", "--timestamps", "--tail", "1", service],
          composeFile: path.resolve(rootDir, "docker-compose.yml"),
          dockerProject,
        });
        const result = Bun.spawnSync(logs.cmd, {
          cwd: rootDir,
          env: resolveEnv(dockerComposeEnv(dockerTarget, infraPorts)),
          timeout: 5000,
          stdout: "pipe",
          stderr: "pipe",
        });
        if (result.success) {
          monitor.lastLine =
            decodeOutput(result.stdout).trimEnd().split("\n").at(-1) ?? "";
        }
      }
      const error = monitor.watch({
        step: service,
        state: detail,
        output: monitor.lastLine,
        lastLine: monitor.lastLine,
        failure: failed ? detail : undefined,
      });
      if (error) {
        panic(error);
      }
    }
    await Bun.sleep(DOCKER_SERVICES_POLL_INTERVAL_MS);
  }
};

const ensureHostDockerKeeper = async ({
  dryRun,
  mode,
}: {
  dryRun: boolean;
  mode: DevMode;
}) => {
  if (!modeIncludesApi(mode)) {
    return Result.ok(null);
  }
  const resolved = resolveDockerTarget({ env: process.env });
  if (resolved.isErr()) {
    return resolved;
  }
  const dockerTarget = resolved.value;
  const approved = resolveInstalledDevDockerKeeper(dockerTarget);
  if (approved.isErr()) {
    const closed = dockerTarget.close();
    if (closed.isErr()) {
      return Result.err(
        new DockerEndpointError({
          message: `${approved.error.message}; ${closed.error.message}`,
          cause: { operation: approved.error, cleanup: closed.error },
        }),
      );
    }
    return approved;
  }
  const label = approved.value;
  if (dryRun || !label) {
    return Result.ok(dockerTarget);
  }
  let diagnostic = "";
  const recovered = await ensureDockerKeeper({
    diagnostic: () => diagnostic,
    label,
    dockerTarget,
    run: (command) => {
      const spec = dockerKeeperCommand({
        command,
        platform: process.platform,
        uid: process.getuid?.(),
      });
      const result = Bun.spawnSync(spec.command, {
        cwd: spec.cwd,
        env: dockerTarget.env,
        stdout: "pipe",
        stderr: "pipe",
        timeout: 5000,
      });
      diagnostic =
        decodeOutput(result.stderr).trimEnd().split("\n").at(-1) ?? "";
      return result.success;
    },
    now: () => performance.now(),
    sleep: async (milliseconds) => Bun.sleep(milliseconds),
  });
  if (recovered.isErr()) {
    const closed = dockerTarget.close();
    if (closed.isErr()) {
      return Result.err(
        new DockerEndpointError({
          message: `${recovered.error.message}; ${closed.error.message}`,
          cause: { operation: recovered.error, cleanup: closed.error },
        }),
      );
    }
    return Result.err(recovered.error);
  }
  return Result.ok(dockerTarget);
};

const ensureDockerServices = async ({
  dockerTarget,
  dockerProject,
  infraPorts,
  markStarted,
  rootDir,
}: {
  dockerTarget: DockerTarget;
  dockerProject: string;
  infraPorts: InfraPorts;
  markStarted: () => void;
  rootDir: string;
}) => {
  if (
    hasLegacyObjectStoreService(
      readSharedDockerServiceStatuses({
        dockerTarget,
        dockerProject,
        infraPorts,
        rootDir,
      }),
    )
  ) {
    runStep({
      ...dockerComposeCommand({
        dockerTarget,
        args: ["down", "--remove-orphans"],
        composeFile: path.resolve(rootDir, "docker-compose.yml"),
        dockerProject,
      }),
      cwd: rootDir,
      env: dockerComposeEnv(dockerTarget, infraPorts),
      label: "Replacing the legacy object-store service",
    });
  }

  const foreignOwners = findForeignContainersOnSharedPorts({
    dockerTarget,
    dockerProject,
    infraPorts,
    rootDir,
  });
  if (foreignOwners.length > 0) {
    const detail = foreignOwners
      .map(
        ({ composeProject, containerName, hostPort }) =>
          `  - host port ${String(hostPort)}: ${containerName} (project ${composeProject || "<none>"})`,
      )
      .join("\n");
    panic(
      `Shared Docker ports are held by containers from another Compose project:\n${detail}\nStop the conflicting stack, or use --infra-offset to shift stella's infra ports.`,
    );
  }

  const failedProbes = describeFailedProbes(
    await probeSharedDockerServices(infraPorts),
  );

  if (failedProbes.length === 0) {
    const currentFailure = getSharedDockerServicesWaitFailure(
      readSharedDockerServiceStatuses({
        dockerTarget,
        dockerProject,
        infraPorts,
        rootDir,
      }),
    );
    if (!currentFailure) {
      console.log("==> Reusing healthy shared Docker services...");
      return;
    }

    console.log(
      `==> Shared Docker services are running but setup is incomplete (${currentFailure}); reconciling Compose project...`,
    );
  } else if (!(await areSharedDockerPortsFree(infraPorts))) {
    panic(
      `Shared Docker ports (${sharedInfraPortList(infraPorts).join(", ")}) are already allocated, but the shared dev services did not pass health checks (${failedProbes.join("; ")}). Stop the conflicting stack, or use --infra-offset to shift stella's infra ports.`,
    );
  }

  // We deliberately omit `--wait` here: the `dev` profile includes the
  // `rustfs-setup` one-shot init container, which exits 0 after creating the
  // bucket. Compose's `--wait` treats that exit as a failure even on success,
  // so we run detached and poll the four core services ourselves. The
  // one-shot setup container is polled separately and must exit successfully.
  markStarted();
  runStep({
    // Refresh the seed image on reconciliation; healthy stacks return above.
    ...dockerComposeCommand({
      dockerTarget,
      args: ["up", "-d", "--build"],
      composeFile: path.resolve(rootDir, "docker-compose.yml"),
      dockerProject,
    }),
    cwd: rootDir,
    env: dockerComposeEnv(dockerTarget, infraPorts),
    label: "Starting Docker services",
  });

  console.log("==> Waiting for shared Docker services to become ready...");
  await waitForSharedDockerServices({
    dockerTarget,
    dockerProject,
    infraPorts,
    rootDir,
  });
};

export const findFirstAvailableOffset = async ({
  checkReusableApiPort = isHealthyApiPort,
  checkPortAvailability = checkPortAvailabilityOnHosts,
  mode,
  startOffset,
}: {
  checkReusableApiPort?: CheckReusableApiPort;
  checkPortAvailability?: (port: number) => Promise<boolean>;
  mode: DevMode;
  startOffset: number;
}) => {
  for (
    let offset = startOffset;
    offset <= startOffset + PORT_SEARCH_LIMIT;
    offset++
  ) {
    const ports = portsForOffset(offset);
    const availability = await Promise.all(
      requiredPortsForMode(mode, ports).map(
        async (port) => await checkPortAvailability(port),
      ),
    );
    if (availability.every(Boolean)) {
      if (mode === "dev:web") {
        const apiPortIsFree = await checkPortAvailability(ports.api);
        if (!apiPortIsFree && !(await checkReusableApiPort(ports.api))) {
          continue;
        }
      }

      return offset;
    }
  }

  return panic(
    `Could not find a free port offset for ${mode} after ${String(PORT_SEARCH_LIMIT)} attempts.`,
  );
};

export const isWorktreeCheckout = (rootDir: string) => {
  const gitPath = path.resolve(rootDir, ".git");
  return existsSync(gitPath) && lstatSync(gitPath).isFile();
};

export const resolveMainRootFromCommonDir = (commonGitDir: string) =>
  path.resolve(commonGitDir, "..");

export const migrateLegacyS3DevCredentials = (contents: string) => {
  const accessKey = /^S3_ACCESS_KEY_ID=(?:"minioadmin"|minioadmin)$/mu;
  const secretKey = /^S3_SECRET_ACCESS_KEY=(?:"minioadmin"|minioadmin)$/mu;
  if (!accessKey.test(contents) || !secretKey.test(contents)) {
    return contents;
  }

  return contents
    .replace(accessKey, () => `S3_ACCESS_KEY_ID="${RUSTFS_S3_DEV_ACCESS_KEY}"`)
    .replace(
      secretKey,
      () => `S3_SECRET_ACCESS_KEY="${RUSTFS_S3_DEV_SECRET_KEY}"`,
    );
};

const migrateEnvFileIfNeeded = (filePath: string, specPath: string) => {
  if (specPath !== "apps/api/.env") {
    return;
  }
  const contents = readFileSync(filePath, "utf-8");
  const migrated = migrateLegacyS3DevCredentials(contents);
  if (migrated !== contents) {
    writeFileSync(filePath, migrated);
  }
};

class WorktreeEnvLinkError extends TaggedError("WorktreeEnvLinkError")<{
  message: string;
  cause?: unknown;
}> {}

export const ensureWorktreeEnvLinks = ({
  createSymlink = symlinkSync,
  currentRoot,
  isWorktree,
  mainRoot,
}: {
  createSymlink?: typeof symlinkSync;
  currentRoot: string;
  isWorktree: boolean;
  mainRoot: string;
}) => {
  let preparedFiles = 0;

  for (const spec of ENV_FILE_SPECS) {
    const targetPath = path.resolve(currentRoot, spec.path);
    const mainEnvPath = path.resolve(mainRoot, spec.path);
    const targetExists = existsSync(targetPath);
    if (
      targetExists &&
      (!isWorktree || lstatSync(targetPath).isSymbolicLink())
    ) {
      migrateEnvFileIfNeeded(targetPath, spec.path);
      continue;
    }

    if (isWorktree && existsSync(mainEnvPath)) {
      if (
        targetExists &&
        (!lstatSync(targetPath).isFile() ||
          !readFileSync(targetPath).equals(readFileSync(mainEnvPath)))
      ) {
        return Result.err(
          new WorktreeEnvLinkError({
            message: `Refusing to replace environment file ${targetPath}: it differs from ${mainEnvPath} or is not a regular file.`,
          }),
        );
      }
      // Compare before migration so an identical older file can become a link.
      migrateEnvFileIfNeeded(mainEnvPath, spec.path);
      mkdirSync(path.dirname(targetPath), { recursive: true });
      const linkPath = targetExists
        ? `${targetPath}.link-${randomUUID()}`
        : targetPath;
      const linked = Result.try(() => {
        createSymlink(mainEnvPath, linkPath);
        if (targetExists) {
          renameSync(linkPath, targetPath);
        }
      });
      if (linked.isErr()) {
        const reason =
          linked.error.cause instanceof Error
            ? linked.error.cause.message
            : linked.error.message;
        const cleanup = targetExists
          ? Result.try(() => rmSync(linkPath, { force: true }))
          : Result.ok(undefined);
        return Result.err(
          new WorktreeEnvLinkError({
            message: `Cannot link environment file ${targetPath} to ${mainEnvPath}: ${reason}${cleanup.isErr() ? `; cleanup failed: ${cleanup.error.message}` : ""}`,
            cause: linked.error,
          }),
        );
      }
      preparedFiles++;
      continue;
    }

    const examplePath = path.resolve(currentRoot, spec.example);
    if (targetExists) {
      // A previous startup may have copied the example before stopping.
      if (
        lstatSync(targetPath).isFile() &&
        existsSync(examplePath) &&
        readFileSync(targetPath).equals(readFileSync(examplePath))
      ) {
        continue;
      }
      return Result.err(
        new WorktreeEnvLinkError({
          message: `Refusing to replace environment file ${targetPath}: source ${mainEnvPath} is missing.`,
        }),
      );
    }

    if (!existsSync(examplePath)) {
      continue;
    }

    mkdirSync(path.dirname(targetPath), { recursive: true });
    copyFileSync(examplePath, targetPath);
    preparedFiles++;
  }

  return Result.ok(preparedFiles);
};

const apiUrlForPort = (port: number) => `http://127.0.0.1:${String(port)}`;
const webUrlForPort = (port: number) => `http://localhost:${String(port)}`;
// The origin the browser, the CLI and Better Auth use; `apiUrlForPort` is the
// runner's own IPv4 probe address.
const publicApiUrlForPort = (port: number) =>
  `http://localhost:${String(port)}`;
const desktopBridgeUrlForPort = (port: number) =>
  `http://127.0.0.1:${String(port)}`;
const desktopViewUrlForPort = (port: number) =>
  `http://127.0.0.1:${String(port)}`;

export const createApiEnv = ({
  baseEnv,
  infraOffset,
  infraPorts,
  ports,
}: {
  baseEnv: NodeJS.ProcessEnv;
  infraOffset: number;
  infraPorts: InfraPorts;
  ports: DevPorts;
}) => ({
  ...baseEnv,
  BETTER_AUTH_COOKIE_PREFIX: `stella-dev-${String(ports.api)}`,
  BETTER_AUTH_URL: publicApiUrlForPort(ports.api),
  // A stack at an infra offset pins its own Postgres below, so it takes the
  // local database gate. At offset 0 the database comes from apps/api/.env,
  // which may name any target, so only the EBS opt-out applies and that
  // target keeps its own busy windows.
  ...(infraOffset > 0
    ? LOCAL_DATABASE_GATE_ENV
    : {
        DB_LOAD_GATE_EBS_SIGNAL:
          LOCAL_DATABASE_GATE_ENV.DB_LOAD_GATE_EBS_SIGNAL,
      }),
  FRONTEND_URL: `http://localhost:${String(ports.web)}`,
  DEPLOY_ENVIRONMENT: "development",
  NODE_ENV: "development",
  // Local development capabilities require an explicit runtime opt-in.
  STELLA_LOCAL_DEV: "1",
  STELLA_API_PORT: String(ports.api),
  STELLA_WEB_PORT: String(ports.web),
  ...(infraOffset > 0 && {
    DATABASE_URL: `postgres://postgres:postgres@localhost:${String(infraPorts.postgres)}/stella`,
    GOTENBERG_URL: `http://localhost:${String(infraPorts.gotenberg)}`,
    REDIS_URL: `redis://localhost:${String(infraPorts.valkey)}`,
    S3_ENDPOINT: `http://localhost:${String(infraPorts.rustfs)}`,
  }),
});

export const createWebEnv = ({
  baseEnv,
  infraOffset,
  infraPorts,
  ports,
}: {
  baseEnv: NodeJS.ProcessEnv;
  infraOffset: number;
  infraPorts: InfraPorts;
  ports: DevPorts;
}) => ({
  ...baseEnv,
  STELLA_API_PORT: String(ports.api),
  STELLA_WEB_PORT: String(ports.web),
  VITE_API_URL: publicApiUrlForPort(ports.api),
  VITE_DESKTOP_BRIDGE_PORT: String(ports.desktopBridge),
  // The browser talks to this stack's own object store, the same one as
  // S3_ENDPOINT in the API env; the content security policy allows only this.
  ...(infraOffset > 0 && {
    VITE_DOCUMENTS_ENDPOINT: `http://localhost:${String(infraPorts.rustfs)}`,
  }),
  // Set these together after inherited/.env values so Vite sees one origin.
  ...(baseEnv["STELLA_DEV_SAME_ORIGIN_API"] === "1" && {
    DEV_API_PROXY_TARGET: apiUrlForPort(ports.api),
    VITE_BROWSER_API_URL: `${webUrlForPort(ports.web)}/api`,
    VITE_PUBLIC_APP_URL: webUrlForPort(ports.web),
  }),
});

export const createDesktopEnv = ({
  baseEnv,
  ports,
}: {
  baseEnv: NodeJS.ProcessEnv;
  ports: DevPorts;
}) => ({
  ...baseEnv,
  STELLA_API_PORT: String(ports.api),
  STELLA_DESKTOP_BRIDGE_PORT: String(ports.desktopBridge),
  STELLA_DESKTOP_VIEW_PORT: String(ports.desktopView),
  STELLA_WEB_PORT: String(ports.web),
});

export const shouldAutoOpenBrowser = ({
  ci = process.env["CI"],
  mode,
  noBrowser,
}: {
  ci?: string;
  mode: DevMode;
  noBrowser: boolean;
}) => modeIncludesWeb(mode) && !noBrowser && ci !== "true";

const decodeOutput = (value: Uint8Array) =>
  new TextDecoder().decode(value).trim();

const resolveEnv = (env: NodeJS.ProcessEnv | undefined) => env ?? process.env;

const stripAppEnvKeys = ({
  baseEnv,
  envFilePath,
}: {
  baseEnv: NodeJS.ProcessEnv;
  envFilePath: string;
}) => {
  if (!existsSync(envFilePath)) {
    return { ...baseEnv };
  }

  const envFile = readFileSync(envFilePath, "utf-8");
  const envKeys = new Set<string>();

  for (const line of envFile.split(/\r?\n/u)) {
    const trimmedLine = line.trim();
    if (
      trimmedLine.length === 0 ||
      trimmedLine.startsWith("#") ||
      !trimmedLine.includes("=")
    ) {
      continue;
    }

    const withoutExport = trimmedLine.startsWith("export ")
      ? trimmedLine.slice("export ".length)
      : trimmedLine;
    const [rawKey] = withoutExport.split("=", 1);
    const key = rawKey?.trim();

    if (!key) {
      continue;
    }

    envKeys.add(key);
  }

  return Object.fromEntries(
    Object.entries(baseEnv).filter(([key]) => !envKeys.has(key)),
  );
};

export const loadEnvFile = (envFilePath: string): Record<string, string> => {
  if (!existsSync(envFilePath)) {
    return {};
  }
  const env = new Map<string, string>();
  const envFile = readFileSync(envFilePath, "utf-8");
  for (const line of envFile.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      continue;
    }
    const withoutExport = trimmed.startsWith("export ")
      ? trimmed.slice("export ".length)
      : trimmed;
    const eqIndex = withoutExport.indexOf("=");
    if (eqIndex === -1) {
      continue;
    }
    const key = withoutExport.slice(0, eqIndex).trim();
    const rawValue = withoutExport.slice(eqIndex + 1).trimStart();
    let quoteChar: string | null = null;
    if (rawValue.startsWith('"')) {
      quoteChar = '"';
    } else if (rawValue.startsWith("'")) {
      quoteChar = "'";
    }
    let endIndex = rawValue.length;
    if (quoteChar !== null) {
      const closingQuote = rawValue.indexOf(quoteChar, 1);
      if (closingQuote !== -1) {
        endIndex = closingQuote + 1;
      }
    } else {
      const hashIndex = rawValue.indexOf("#");
      if (hashIndex !== -1) {
        endIndex = hashIndex;
      }
    }
    let value = rawValue.slice(0, endIndex).trim();
    if (
      quoteChar !== null &&
      value.startsWith(quoteChar) &&
      value.endsWith(quoteChar)
    ) {
      value = value.slice(1, -1);
    }
    env.set(key, value);
  }

  return Object.fromEntries(env);
};

// `.env` is written once, so a variable `.env.example` gains later would stop
// every existing checkout from booting. The example's values sit underneath the
// checkout's own; the file itself is left alone, since worktrees share it.
export const loadEnvFileWithExampleDefaults = (
  envFilePath: string,
  inherited: NodeJS.ProcessEnv = process.env,
) =>
  expandEnvMap({
    ...Object.fromEntries(
      Object.entries(loadEnvFile(`${envFilePath}.example`)).map(
        ([key, value]) => [key, inherited[key] ?? value],
      ),
    ),
    ...loadEnvFile(envFilePath),
  });

export const expandEnvMap = (
  env: Record<string, string>,
): Record<string, string> => {
  const expanded = new Map(Object.entries(env));
  const cache = new Map<string, string>();
  const visiting = new Set<string>();

  const resolveKey = (key: string): string => {
    const cached = cache.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const rawVal = expanded.get(key) ?? process.env[key];
    if (rawVal === undefined) {
      return "";
    }
    if (visiting.has(key)) {
      return rawVal;
    }
    visiting.add(key);
    const resolved = rawVal
      .replace(
        /(?<!\\)\$(?:\{(?<braced>[^}]+)\}|(?<bare>[a-zA-Z_][a-zA-Z0-9_]*))/gu,
        (_, braced, bare) => {
          const varName = braced || bare;
          return resolveKey(varName);
        },
      )
      .replace(/\\(?<dollar>\$)/gu, "$<dollar>");
    visiting.delete(key);
    cache.set(key, resolved);
    return resolved;
  };

  for (const key of expanded.keys()) {
    expanded.set(key, resolveKey(key));
  }
  return Object.fromEntries(expanded);
};

const runCommandText = ({
  cmd,
  cwd,
  env,
}: {
  cmd: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
}) => {
  const result = Bun.spawnSync(cmd, {
    cwd,
    env: resolveEnv(env),
    stderr: "pipe",
    stdout: "pipe",
  });

  if (!result.success) {
    const stderr = decodeOutput(result.stderr);
    panic(stderr || `Command failed: ${cmd.join(" ")}`);
  }

  return decodeOutput(result.stdout);
};

const runStep = (step: Step) => {
  console.log(`==> ${step.label}...`);
  const startedAt = Temporal.Now.instant().epochMilliseconds;
  const result = Bun.spawnSync(step.cmd, {
    cwd: step.cwd,
    env: resolveEnv(step.env),
    stderr: "inherit",
    stdout: "inherit",
  });

  if (!result.success) {
    panic(`${step.label} failed with exit code ${String(result.exitCode)}.`);
  }
  const seconds = (Temporal.Now.instant().epochMilliseconds - startedAt) / 1000;
  console.log(`    ${step.label} took ${seconds.toFixed(1)} s`);
};

const validateApiHealth = (response: Response, bodyText: string) => {
  if (!response.ok) {
    return `expected 200 from /health, received ${String(response.status)}`;
  }

  const payload = readJson(bodyText);
  if (!isRecord(payload) || payload["status"] !== "ok") {
    return "expected JSON body with status=ok";
  }

  return undefined;
};

const validateWebHtml = (response: Response, bodyText: string) => {
  if (!response.ok) {
    return `expected 200 from web root, received ${String(response.status)}`;
  }

  return bodyText.includes(WEB_HTML_MARKER)
    ? undefined
    : `expected HTML marker ${WEB_HTML_MARKER}`;
};

const validateDesktopBridgeHealth =
  (expectedPort: number) => (response: Response, bodyText: string) => {
    if (!response.ok) {
      return `expected 200 from desktop bridge health, received ${String(response.status)}`;
    }

    const payload = readJson(bodyText);
    if (!isRecord(payload) || payload["ok"] !== true) {
      return "expected desktop bridge health payload with ok=true";
    }

    if (payload["bridgePort"] !== expectedPort) {
      return `expected bridgePort=${String(expectedPort)}`;
    }

    return undefined;
  };

// Set by main()'s shutdown handler as soon as a shutdown (Ctrl+C, SIGTERM,
// or a sibling child exiting) starts. The readiness watcher
// checks this so a child killed as part of an intentional shutdown during
// startup is treated as a clean exit, not a crash.
let isShuttingDown = false;

const OWNER_POLL_INTERVAL_MS = 5000;

// Thrown when a shutdown interrupts an in-progress startup step (a readiness
// wait, or spawning the next batch of persistent children). main()'s startup
// try/catch treats this as "stop the startup sequence" rather than a crash:
// it does not rethrow to the top-level handler (which would log a crash
// message and call process.exit(1)), and it does not call process.exit
// itself. The signal handler's own in-flight shutdown() call already owns
// tearing down children and exiting the process; this just stops main()
// from racing it by continuing to start more steps.
class DevRunnerShutdownSignalError extends Error {
  constructor() {
    super("Dev runner shutdown requested during startup.");
    this.name = "DevRunnerShutdownSignalError";
  }
}

const isDevRunnerShutdownSignal = (
  error: unknown,
): error is DevRunnerShutdownSignalError =>
  error instanceof DevRunnerShutdownSignalError;

// Keep the API-before-web probe order, but observe every exit immediately.
// An intentional stop must interrupt startup without reporting a crash.
const waitForReadinessChecks = async (
  runningSteps: readonly RunningStep[],
  checks: readonly HttpReadinessCheck[],
) => {
  const controller = new AbortController();
  const { signal } = controller;
  const exits = runningSteps.map(async ({ child, label, output }) => {
    const exitCode = await child.exited;
    if (signal.aborted) {
      return;
    }
    if (isShuttingDown) {
      throw new DevRunnerShutdownSignalError();
    }
    panic(
      `${label} exited with code ${String(exitCode)} before it became ready. Last output: ${output.sample().lastLine || "(none)"}`,
    );
  });
  const poll = async () => {
    for (const [index, check] of checks.entries()) {
      if (signal.aborted) {
        return;
      }
      const step =
        runningSteps[index] ??
        panic(`No running process found for readiness check "${check.label}".`);
      const error = await pollHttpStartup({
        label: check.label,
        stallMs: check.stallMs,
        sample: step.output.sample,
        now: () => performance.now(),
        sleep: async () => Bun.sleep(300),
        signal,
        request: async (init) => fetch(check.url, init),
        validate: check.validate,
      });
      if (error) {
        panic(error);
      }
    }
  };
  try {
    await Promise.race([poll(), ...exits]);
  } finally {
    controller.abort();
    for (const step of runningSteps) {
      step.output.stopTracking();
    }
  }
};

const spawnPersistentStep = (step: Step, rootDir: string) => {
  console.log(`==> Starting ${step.label}...`);
  const env = resolveEnv(step.env);

  return spawnDevProcess({
    rootDir,
    cmd: step.cmd,
    label: step.label,
    cwd: step.cwd,
    env,
    output: "pipe",
    stdin: "inherit",
  }).map((child) => {
    const output = startupOutput();
    const reportStreamFailure = (error: unknown) => {
      console.error(
        `Cannot forward ${step.label} output: ${formatErrorChain(error)}`,
      );
    };
    if (child.stdout instanceof ReadableStream) {
      output.forward(child.stdout, process.stdout).catch(reportStreamFailure);
    }
    if (child.stderr instanceof ReadableStream) {
      output.forward(child.stderr, process.stderr).catch(reportStreamFailure);
    }
    return { ...step, env, child, output };
  });
};

type BackgroundStep = Step & { child: Bun.Subprocess; startedAt: number };

const startBackgroundStep = (step: Step, rootDir: string) => {
  console.log(`==> ${step.label}...`);
  const env = resolveEnv(step.env);
  return spawnDevProcess({
    rootDir,
    cmd: step.cmd,
    label: step.label,
    cwd: step.cwd,
    env,
    output: "inherit",
    stdin: "ignore",
  }).map((child) => ({
    cmd: step.cmd,
    cwd: step.cwd,
    env,
    label: step.label,
    child,
    startedAt: Temporal.Now.instant().epochMilliseconds,
  }));
};

// Cleanup runs while the startup failure is still unreported, so a failed
// group stop is reported here instead of thrown over the original error.
export const reportGroupStopFailure = (
  groupStop: Result<string[], DevProcessGroupError>,
  report: (message: string) => void = console.error,
) => {
  if (groupStop.isOk()) {
    return true;
  }
  report(`Dev process group stop failed: ${formatErrorChain(groupStop.error)}`);
  return false;
};

const finishBackgroundStep = async (step: BackgroundStep) => {
  const exitCode = await step.child.exited;
  if (exitCode !== 0) {
    panic(`${step.label} failed with exit code ${String(exitCode)}.`);
  }
  const seconds =
    (Temporal.Now.instant().epochMilliseconds - step.startedAt) / 1000;
  console.log(`    ${step.label} took ${seconds.toFixed(1)} s`);
};

const createGitContext = (cwd: string): GitContext => {
  const currentRoot = runCommandText({
    cmd: [resolveCommandPath("git"), "rev-parse", "--show-toplevel"],
    cwd,
  });
  const commonGitDirOutput = runCommandText({
    cmd: [resolveCommandPath("git"), "rev-parse", "--git-common-dir"],
    cwd,
  });
  const commonGitDir = resolveMaybeRelativePath(
    currentRoot,
    commonGitDirOutput,
  );
  const isWorktree = isWorktreeCheckout(currentRoot);

  return {
    // Symlinked parents (macOS /tmp, linked worktree roots) would otherwise
    // hash the same checkout to different offsets depending on the cwd it was
    // reached through.
    canonicalRoot: realpathSync(currentRoot),
    commonGitDir,
    currentRoot,
    isWorktree,
    mainRoot: isWorktree
      ? resolveMainRootFromCommonDir(commonGitDir)
      : currentRoot,
  };
};

export const buildPreparationSteps = ({
  infraOffset,
  infraPorts,
  mode,
  ports,
  rootDir,
  skipDbPush,
  skipInstall,
}: {
  infraOffset: number;
  infraPorts: InfraPorts;
  mode: DevMode;
  ports: DevPorts;
  rootDir: string;
  skipDbPush: boolean;
  skipInstall: boolean;
}) => {
  const steps: Step[] = [];

  if (!skipInstall) {
    steps.push({
      cmd: [resolveCommandPath("bun"), "ci"],
      cwd: rootDir,
      label: "Installing dependencies with bun ci",
    });
  }

  if (modeIncludesApi(mode)) {
    steps.push({
      cmd: [resolveCommandPath("bun"), "run", "generate:capability-runtime"],
      cwd: path.resolve(rootDir, "apps/api"),
      label: "Preparing API runtime sources",
    });
  }

  if (!skipDbPush && modeIncludesApi(mode)) {
    steps.push({
      cmd: [resolveCommandPath("bun"), "run", "db:migrate"],
      cwd: path.resolve(rootDir, "apps/api"),
      env: buildApiEnv({ infraOffset, infraPorts, ports, rootDir }),
      label: "Applying database migrations",
    });
  }

  return steps;
};

type BuildApiEnvOptions = {
  infraOffset: number;
  infraPorts: InfraPorts;
  ports: DevPorts;
  rootDir: string;
};

const buildApiEnv = ({
  infraOffset,
  infraPorts,
  ports,
  rootDir,
}: BuildApiEnvOptions) => {
  const envFilePath = path.resolve(rootDir, "apps/api/.env");
  const env: NodeJS.ProcessEnv = {
    ...loadEnvFileWithExampleDefaults(envFilePath),
    ...createApiEnv({
      baseEnv: stripAppEnvKeys({ baseEnv: process.env, envFilePath }),
      infraOffset,
      infraPorts,
      ports,
    }),
  };
  return {
    ...env,
    CONTENT_ENCRYPTION_KEY:
      env["CONTENT_ENCRYPTION_KEY"] ||
      unwrapContentEncryptionKey(readOrCreateDevContentEncryptionKey(rootDir)),
  };
};

// A throwing match err arm is rewrapped by better-result as an opaque
// "match err handler threw" panic; branch outside `match` to keep the cause.
const unwrapContentEncryptionKey = (
  result: ReturnType<typeof readOrCreateDevContentEncryptionKey>,
) => {
  if (result.isErr()) {
    return panic(result.error.message, result.error);
  }
  return result.value;
};

type ApiScriptStepOptions = BuildApiEnvOptions & {
  args: string[];
  label: string;
};

// An apps/api script run against this stack's database, object store and
// auth settings, exactly as the API process sees them.
const buildApiScriptStep = ({
  args,
  label,
  ...envOptions
}: ApiScriptStepOptions) => ({
  cmd: [resolveCommandPath("bun"), ...args],
  cwd: path.resolve(envOptions.rootDir, "apps/api"),
  env: buildApiEnv(envOptions),
  label,
});

// A seeded stack serves only what its seed wrote. The case-law fixture lives
// in this database's Postgres search projection, so search reads it there
// whichever provider apps/api/.env names; a public-law database URL in that
// file then fails the API's startup check instead of serving another corpus.
const SEEDED_STACK_LEGAL_SEARCH_PROVIDER = "pg-fts";

const SEEDED_ORGANIZATION_GRANTS_PRELOAD =
  "./scripts/grant-seeded-organization-features.ts";

const withSeededStackSearch = (env: NodeJS.ProcessEnv) => ({
  ...env,
  LEGAL_SEARCH_PROVIDER: SEEDED_STACK_LEGAL_SEARCH_PROVIDER,
});

// The test user, its session and Playwright storage state, then the fixture
// matters, contacts, documents and public case law.
const buildSeedStep = (options: BuildApiEnvOptions): Step => {
  const step = buildApiScriptStep({
    ...options,
    args: ["run", "db:seed-local"],
    label: "Seeding local fixtures",
  });
  return { ...step, env: withSeededStackSearch(step.env) };
};

const buildSealCheckStep = (options: BuildApiEnvOptions) =>
  buildApiScriptStep({
    ...options,
    args: [
      "scripts/seed-seal.ts",
      "check",
      devStatePath(options.rootDir, SEAL_FILE),
    ],
    label: "Checking the seal",
  });

// Fingerprints every table once the seed and the servers' own start-up writes
// are done; see apps/api/scripts/seed-seal.ts.
const buildSealStep = (options: BuildApiEnvOptions) =>
  buildApiScriptStep({
    ...options,
    args: [
      "scripts/seed-seal.ts",
      "write",
      devStatePath(options.rootDir, SEAL_FILE),
    ],
    label: "Sealing the seeded content",
  });

type StackScriptOptions = {
  apiUrl: string;
  args: string[];
  infraOffset: number;
  label: string;
  rootDir: string;
  webUrl: string;
};

/**
 * An apps/api script against a running stack described by its runtime file,
 * for tools outside the runner (`agent-session.ts`).
 */
export const buildStackScriptStep = ({
  apiUrl,
  infraOffset,
  webUrl,
  ...rest
}: StackScriptOptions) =>
  buildApiScriptStep({
    ...rest,
    infraOffset,
    infraPorts: infraPortsForOffset(infraOffset),
    // The API environment reads only the API and web ports.
    ports: {
      ...portsForOffset(0),
      api: Number(new URL(apiUrl).port),
      web: Number(new URL(webUrl).port),
    },
  });

export const buildPersistentSteps = ({
  infraOffset,
  infraPorts,
  mode,
  ports,
  rootDir,
  seeded,
}: {
  infraOffset: number;
  infraPorts: InfraPorts;
  mode: DevMode;
  ports: DevPorts;
  rootDir: string;
  /** Whether this run seeds the stack (`--seed`). */
  seeded: boolean;
}): PersistentSteps => {
  const webBaseEnv = stripAppEnvKeys({
    baseEnv: process.env,
    envFilePath: path.resolve(rootDir, "apps/web/.env"),
  });
  const desktopBaseEnv = stripAppEnvKeys({
    baseEnv: process.env,
    envFilePath: path.resolve(rootDir, "apps/desktop/.env"),
  });
  const configuredApiEnv = buildApiEnv({
    infraOffset,
    infraPorts,
    ports,
    rootDir,
  });
  // Widened to the env map the steps take, so any key reads the same way on
  // both branches.
  const apiEnv: NodeJS.ProcessEnv = seeded
    ? {
        ...withSeededStackSearch(configuredApiEnv),
        SCHEDULED_JOBS_MODE: "disabled",
      }
    : configuredApiEnv;
  const webEnv = {
    ...loadEnvFileWithExampleDefaults(path.resolve(rootDir, "apps/web/.env")),
    ...createWebEnv({
      baseEnv: webBaseEnv,
      infraOffset,
      infraPorts,
      ports,
    }),
  };
  const desktopEnv = {
    ...expandEnvMap(loadEnvFile(path.resolve(rootDir, "apps/desktop/.env"))),
    ...createDesktopEnv({
      baseEnv: desktopBaseEnv,
      ports,
    }),
  };
  const primary: Step[] = [];
  const secondary: Step[] = [];
  // bun --watch holds a descriptor per imported file and directory, node_modules
  // included, and cannot exclude paths. Seeded stacks are driven by agents that
  // restart them explicitly, so only interactive dev pays for hot reload.
  const watchArgs = seeded ? [] : ["--watch"];
  // The seeded organization sees every invitation feature; grants in
  // apps/api/.env stay in place alongside it.
  const seededGrantArgs = seeded
    ? ["--preload", SEEDED_ORGANIZATION_GRANTS_PRELOAD]
    : [];

  if (modeIncludesApi(mode)) {
    primary.push({
      cmd: [
        resolveCommandPath("bun"),
        "--no-clear-screen",
        "--no-env-file",
        "--preload",
        "./src/dev/register-mock-ai.ts",
        ...seededGrantArgs,
        ...watchArgs,
        "src/server.ts",
      ],
      cwd: path.resolve(rootDir, "apps/api"),
      env: apiEnv,
      label: "API server",
    });
  }

  if (modeIncludesWeb(mode)) {
    primary.push({
      cmd: [
        resolveCommandPath("bun"),
        "run",
        "dev",
        "--",
        "--port",
        String(ports.web),
        "--host",
        "localhost",
        "--strictPort",
      ],
      cwd: path.resolve(rootDir, "apps/web"),
      env: webEnv,
      label: "Web server",
    });
  }

  // Uploads only become searchable, extractable, and readable by AI once the
  // document-processing and file-derivative workers drain their runs; without
  // them every upload stays queued forever. Workers have no HTTP surface, so
  // they follow readiness-checked steps: checks pair with steps by position. Seeded stacks
  // keep the scheduler disabled in the API process, but run the
  // queue workers separately so uploaded documents are processed locally.
  if (
    modeIncludesApi(mode) &&
    (seeded || apiEnv["SCHEDULED_JOBS_MODE"] !== "disabled")
  ) {
    for (const { entrypoint, label } of [
      {
        entrypoint: "src/scripts/document-processing-worker.ts",
        label: "Document processing worker",
      },
      {
        entrypoint: "src/scripts/file-derivative-worker.ts",
        label: "File derivative worker",
      },
    ]) {
      primary.push({
        cmd: [
          resolveCommandPath("bun"),
          "--no-clear-screen",
          "--no-env-file",
          "--preload",
          "./src/dev/register-mock-ai.ts",
          ...watchArgs,
          entrypoint,
        ],
        cwd: path.resolve(rootDir, "apps/api"),
        env: seeded ? { ...apiEnv, SCHEDULED_JOBS_MODE: "enabled" } : apiEnv,
        label,
      });
    }
  }

  if (modeIncludesDesktop(mode)) {
    // Tauri's beforeDevCommand spawns dev:view itself; we override devUrl
    // so Tauri waits for the runner-allocated port instead of the static
    // 5177 baked into tauri.conf.json.
    const tauriConfigOverride = JSON.stringify({
      build: { devUrl: desktopViewUrlForPort(ports.desktopView) },
    });
    secondary.push({
      cmd: [
        resolveCommandPath("bun"),
        "run",
        "dev",
        "--",
        "-c",
        tauriConfigOverride,
      ],
      cwd: path.resolve(rootDir, "apps/desktop"),
      env: desktopEnv,
      label: "Desktop app",
    });
  }

  return {
    primary,
    secondary,
  };
};

const buildReadinessChecks = ({
  mode,
  ports,
}: {
  mode: DevMode;
  ports: DevPorts;
}): ReadinessChecks => {
  const primary: HttpReadinessCheck[] = [];
  const secondary: HttpReadinessCheck[] = [];

  if (modeIncludesApi(mode)) {
    primary.push({
      label: "API server",
      url: `${apiUrlForPort(ports.api)}/health`,
      validate: validateApiHealth,
    });
  }

  if (modeIncludesWeb(mode)) {
    primary.push({
      label: "Web server",
      url: webUrlForPort(ports.web),
      validate: validateWebHtml,
    });
  }

  if (modeIncludesDesktop(mode)) {
    secondary.push({
      label: "Desktop bridge",
      // Cold Rust compile of the Tauri crate routinely takes several
      // minutes; the bridge only binds after the build finishes.
      stallMs: 900_000,
      url: `${desktopBridgeUrlForPort(ports.desktopBridge)}/health`,
      validate: validateDesktopBridgeHealth(ports.desktopBridge),
    });
  }

  return {
    primary,
    secondary,
  };
};

const browserCommandForUrl = (url: string) => {
  if (process.platform === "darwin") {
    return [resolveCommandPath("open"), url];
  }

  if (process.platform === "linux") {
    return [resolveCommandPath("xdg-open"), url];
  }

  if (process.platform === "win32") {
    return ["cmd", "/c", "start", "", url];
  }

  return undefined;
};

const openBrowser = (url: string) => {
  const command = browserCommandForUrl(url);
  if (!command) {
    return false;
  }

  try {
    Bun.spawn(command, {
      stderr: "ignore",
      stdout: "ignore",
      timeout: DEFAULT_OPEN_BROWSER_TIMEOUT_MS,
    });
    return true;
  } catch {
    return false;
  }
};

const printSummary = ({
  browserWillOpen,
  infraOffset,
  infraOffsetSource,
  infraPorts,
  preparedEnvFiles,
  mode,
  offset,
  offsetSource,
  ports,
  rootDir,
}: {
  browserWillOpen: boolean;
  infraOffset: number;
  infraOffsetSource: string;
  infraPorts: InfraPorts;
  preparedEnvFiles: number;
  mode: DevMode;
  offset: number;
  offsetSource: string;
  ports: DevPorts;
  rootDir: string;
}) => {
  console.log("");
  console.log("Stella dev runner");
  console.log(`  mode: ${mode}`);
  console.log(`  root: ${rootDir}`);
  console.log(`  offset: ${String(offset)} (${offsetSource})`);
  if (modeIncludesApi(mode)) {
    console.log(
      `  infra offset: ${String(infraOffset)} (${infraOffsetSource})`,
    );
  }
  console.log(`  env files prepared: ${String(preparedEnvFiles)}`);
  if (modeIncludesWeb(mode)) {
    console.log(`  web: ${webUrlForPort(ports.web)}`);
    console.log(
      `  browser: ${browserWillOpen ? "auto-open enabled" : "disabled"}`,
    );
  }
  if (modeIncludesApi(mode)) {
    console.log(`  api: ${apiUrlForPort(ports.api)}`);
    console.log(`  postgres: localhost:${String(infraPorts.postgres)}`);
    console.log(`  valkey: localhost:${String(infraPorts.valkey)}`);
    console.log(`  rustfs: localhost:${String(infraPorts.rustfs)}`);
    console.log(`  gotenberg: localhost:${String(infraPorts.gotenberg)}`);
  }
  if (modeIncludesDesktop(mode)) {
    console.log(`  desktop view: ${desktopViewUrlForPort(ports.desktopView)}`);
    console.log(
      `  desktop bridge: ${desktopBridgeUrlForPort(ports.desktopBridge)}`,
    );
  }
  console.log("");
};

const printDryRun = ({
  browserWillOpen,
  infraOffset,
  infraOffsetSource,
  infraPorts,
  preparedEnvFiles,
  mode,
  offset,
  offsetSource,
  persistentSteps,
  ports,
  preparationSteps,
  rootDir,
}: {
  browserWillOpen: boolean;
  infraOffset: number;
  infraOffsetSource: string;
  infraPorts: InfraPorts;
  preparedEnvFiles: number;
  mode: DevMode;
  offset: number;
  offsetSource: string;
  persistentSteps: PersistentSteps;
  ports: DevPorts;
  preparationSteps: Step[];
  rootDir: string;
}) => {
  printSummary({
    browserWillOpen,
    infraOffset,
    infraOffsetSource,
    infraPorts,
    preparedEnvFiles,
    mode,
    offset,
    offsetSource,
    ports,
    rootDir,
  });
  console.log("Preparation steps:");
  for (const step of preparationSteps) {
    console.log(`  - ${step.cmd.join(" ")}`);
  }
  console.log("Persistent steps:");
  for (const step of [
    ...persistentSteps.primary,
    ...persistentSteps.secondary,
  ]) {
    console.log(`  - ${step.cmd.join(" ")}`);
  }
};

const readKnownDockerProjects = ({
  rootDir,
  dockerTarget,
}: {
  rootDir: string;
  dockerTarget: DockerTarget;
}) => [
  ...readDockerComposeProjectOwnershipOutput({ rootDir, dockerTarget })
    .split("\n")
    .map((line) => line.split("\t").at(0) ?? ""),
  ...runCommandText({
    ...dockerCommand(dockerTarget, [
      "volume",
      "ls",
      "--format",
      '{{.Label "com.docker.compose.project"}}',
    ]),
    cwd: rootDir,
  }).split("\n"),
];

type ResolveInfraOffsetOptions = {
  dockerTarget: DockerTarget | null;
  gitContext: GitContext;
  mode: DevMode;
  ports: DevPorts;
  setting: InfraOffsetSetting;
};

const resolveInfraOffset = async ({
  dockerTarget,
  gitContext,
  mode,
  ports,
  setting,
}: ResolveInfraOffsetOptions): Promise<ResolvedOffset> => {
  switch (setting.type) {
    case "fixed": {
      return { offset: setting.offset, source: "configured" };
    }
    case "auto": {
      // Web-only modes start no containers, and the root checkout owns the
      // default ports.
      if (!modeIncludesApi(mode) || !gitContext.isWorktree) {
        return { offset: 0, source: "default ports" };
      }
      if (dockerTarget === null) {
        panic("API infrastructure requires a resolved Docker endpoint.");
      }
      return await resolveAutoInfraOffset({
        isPortFree: async (port) => await checkPortAvailabilityOnHosts(port),
        knownProjects: readKnownDockerProjects({
          rootDir: gitContext.mainRoot,
          dockerTarget,
        }),
        reservedPorts: requiredPortsForMode(mode, ports),
        worktreePath: gitContext.canonicalRoot,
      });
    }
    default: {
      setting satisfies never;
      return panic(`Unhandled infra offset setting: ${String(setting)}`);
    }
  }
};

const main = async () => {
  const config = readDevRunnerConfig();
  if (Result.isError(config)) {
    panic(config.error.message);
  }
  const parsedArgs = config.value;
  const gitContext = createGitContext(process.cwd());
  const preparedEnvFilesResult = ensureWorktreeEnvLinks({
    currentRoot: gitContext.currentRoot,
    isWorktree: gitContext.isWorktree,
    mainRoot: gitContext.mainRoot,
  });
  if (Result.isError(preparedEnvFilesResult)) {
    panic(preparedEnvFilesResult.error.message);
  }
  const preparedEnvFiles = preparedEnvFilesResult.value;

  const { devInstance, mode, portOffset } = parsedArgs;
  using dockerTarget = (
    await ensureHostDockerKeeper({
      dryRun: parsedArgs.dryRun,
      mode,
    })
  ).unwrap("Development Docker endpoint preparation failed");
  // Offsets resolve before any process or container starts, so a signal
  // during resolution has nothing to clean up.
  const initialOffset = resolveOffset({
    devInstance,
    isWorktree: gitContext.isWorktree,
    portOffset,
    worktreePath: gitContext.canonicalRoot,
  });
  const resolvedOffset = await findFirstAvailableOffset({
    mode,
    startOffset: initialOffset.offset,
  });
  const ports = portsForOffset(resolvedOffset);
  const offsetSource =
    resolvedOffset === initialOffset.offset
      ? initialOffset.source
      : `${initialOffset.source}; adjusted for free ports`;
  const resolvedInfraOffset = await resolveInfraOffset({
    dockerTarget,
    gitContext,
    mode,
    ports,
    setting: parsedArgs.infraOffset,
  });
  const infraOffset = resolvedInfraOffset.offset;
  const infraPorts = infraPortsForOffset(infraOffset);
  const dockerProject = dockerProjectName({
    infraOffset,
    isWorktree: gitContext.isWorktree,
    worktreePath: gitContext.canonicalRoot,
  });
  const composeFile = path.resolve(
    gitContext.currentRoot,
    "docker-compose.yml",
  );
  const managesDocker = !parsedArgs.dryRun && dockerTarget !== null;
  const children: RunningStep[] = [];
  // One-shot steps running beside the servers; kept apart from `children`,
  // whose first exit means a server died.
  const backgroundSteps: BackgroundStep[] = [];
  let cleanupPromise: Promise<boolean> | undefined;
  let ownsDockerProject = false;

  // `unwrap` panics with the group error as its cause, which
  // `formatErrorChain` reports; a throwing `match` err arm would not.
  const processGroupValue = <T>(result: Result<T, DevProcessGroupError>) =>
    result.unwrap("Dev process group operation failed");

  const closeDockerTarget = () => {
    if (dockerTarget === null) {
      return true;
    }
    const closed = dockerTarget.close();
    if (closed.isErr()) {
      console.error(
        `Docker TLS snapshot cleanup failed: ${formatErrorChain(closed.error)}`,
      );
      return false;
    }
    return true;
  };

  const cleanup = async () => {
    if (cleanupPromise) {
      return cleanupPromise;
    }

    isShuttingDown = true;
    cleanupPromise = (async () => {
      const groupStop = await stopDevProcessGroups({
        rootDir: gitContext.currentRoot,
      });
      if (groupStop.isOk()) {
        removeDevRuntime(gitContext.currentRoot, process.pid);
      }
      if (groupStop.isOk() && groupStop.value.length > 0) {
        console.warn(
          `Forced ${groupStop.value.join(", ")} to exit after the graceful shutdown deadline.`,
        );
      }

      const groupStopped = reportGroupStopFailure(groupStop);
      if (!ownsDockerProject || dockerTarget === null) {
        const closed = closeDockerTarget();
        return groupStopped && closed;
      }

      const stopped = Result.try({
        try: () =>
          stopDockerProject({
            dockerTarget,
            composeFile,
            dockerProject,
            rootDir: gitContext.mainRoot,
          }),
        catch: (cause) =>
          cause instanceof Error ? cause.message : String(cause),
      });
      if (stopped.isErr()) {
        console.error(
          `Docker cleanup failed for ${dockerProject}: ${stopped.error}`,
        );
      }
      const closed = closeDockerTarget();
      return stopped.isOk() && groupStopped && closed;
    })();

    return cleanupPromise;
  };

  const shutdown = async (exitCode: number) => {
    const cleanupSucceeded = await cleanup();
    process.exit(cleanupSucceeded ? exitCode : 1);
  };

  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => {
      shutdown(0).catch((error: unknown) => {
        console.error(`Dev runner shutdown failed: ${formatErrorChain(error)}`);
        process.exit(1);
      });
    });
  }

  const preparationSteps = buildPreparationSteps({
    infraOffset,
    infraPorts,
    mode,
    ports,
    rootDir: gitContext.currentRoot,
    skipDbPush: parsedArgs.skipDbPush,
    skipInstall: parsedArgs.skipInstall,
  });
  const persistentSteps = buildPersistentSteps({
    infraOffset,
    infraPorts,
    mode,
    ports,
    rootDir: gitContext.currentRoot,
    seeded: parsedArgs.seed,
  });
  const readinessChecks = buildReadinessChecks({
    mode,
    ports,
  });
  const browserWillOpen = shouldAutoOpenBrowser({
    mode,
    noBrowser: parsedArgs.noBrowser,
  });

  if (parsedArgs.dryRun) {
    printDryRun({
      browserWillOpen,
      infraOffset,
      infraOffsetSource: resolvedInfraOffset.source,
      infraPorts,
      preparedEnvFiles,
      mode,
      offset: resolvedOffset,
      offsetSource,
      persistentSteps,
      ports,
      preparationSteps,
      rootDir: gitContext.currentRoot,
    });
    return;
  }

  const probe = probeHostFileUsage();
  const admission = decideHostAdmission({
    usage: probe.isOk() ? probe.value : null,
  });
  if (admission.type === "refuse") {
    panic(admission.message);
  }
  if (admission.type === "admit-unverified") {
    console.warn(admission.reason);
  }

  const ownerPid = parseOwnerPid(process.env[DEV_OWNER_PID_ENV]);
  const ownerWatch = setInterval(() => {
    const reason = stackShutdownReason({
      checkoutExists: existsSync(gitContext.currentRoot),
      ownerAlive: ownerPid === null ? null : isPidAlive(ownerPid),
    });
    if (reason === null || isShuttingDown) {
      return;
    }
    console.error(`Stopping the dev stack: ${reason}.`);
    shutdown(0).catch((error: unknown) => {
      console.error("Dev runner shutdown failed:", error);
      process.exit(1);
    });
  }, OWNER_POLL_INTERVAL_MS);
  ownerWatch.unref();

  const startSteps = (steps: readonly Step[]): RunningStep[] => {
    if (isShuttingDown) {
      throw new DevRunnerShutdownSignalError();
    }

    // Register each child immediately so cleanup covers partial startup.
    return steps.map((step) => {
      const runningStep = processGroupValue(
        spawnPersistentStep(step, gitContext.currentRoot),
      );
      children.push(runningStep);
      return runningStep;
    });
  };

  try {
    if (managesDocker) {
      console.log("==> Checking Docker engine...");
      runStep({
        ...dockerCommand(dockerTarget, ["ps"]),
        cwd: gitContext.currentRoot,
        label: "Verifying Docker engine health",
      });
      const ownershipOutput = readDockerComposeProjectOwnershipOutput({
        rootDir: gitContext.mainRoot,
        dockerTarget,
      });
      if (
        hasConflictingDockerOwner({
          dockerProject,
          initialOffset: initialOffset.offset,
          output: ownershipOutput,
          resolvedOffset,
        })
      ) {
        panic(
          `Docker project ${dockerProject} already belongs to another dev runner in this worktree. Stop that runner before starting another API process.`,
        );
      }
      ownsDockerProject =
        parseDockerProjectOwnership(ownershipOutput).has(dockerProject);
      removeProjectsForDeletedWorktrees({
        dockerTarget,
        composeFile,
        ownershipOutput,
        rootDir: gitContext.mainRoot,
      });
      const legacyDockerProject = legacyDockerProjectName(infraOffset);
      if (
        legacyDockerProject !== dockerProject &&
        dockerProjectBelongsToWorktree({
          dockerProject: legacyDockerProject,
          output: ownershipOutput,
          worktreePaths: [gitContext.currentRoot, gitContext.canonicalRoot],
        })
      ) {
        stopDockerProject({
          dockerTarget,
          composeFile,
          dockerProject: legacyDockerProject,
          rootDir: gitContext.mainRoot,
        });
      }
      await ensureDockerServices({
        dockerTarget,
        dockerProject,
        infraPorts,
        markStarted: () => {
          ownsDockerProject = true;
        },
        rootDir: gitContext.currentRoot,
      });
      const postgresContainer = runCommandText({
        ...dockerComposeCommand({
          dockerTarget,
          args: ["ps", "-q", "postgres"],
          composeFile,
          dockerProject,
        }),
        cwd: gitContext.currentRoot,
        env: dockerComposeEnv(dockerTarget, infraPorts),
      });
      runStep({
        cmd: [
          resolveCommandPath("bash"),
          "scripts/configure-test-postgres.sh",
          postgresContainer.trim(),
          "postgres",
          "stella",
          dockerTarget.host,
          "captured",
        ],
        cwd: gitContext.currentRoot,
        env: dockerTarget.env,
        label: "Verifying Postgres execution and owner parity",
      });
    }

    for (const step of preparationSteps) {
      try {
        runStep(step);
      } catch (error) {
        if (step.cmd.at(1) === "ci") {
          console.error(
            "ERROR: bun ci failed; the lockfile is out of sync. Run `bun install` intentionally, review the diff, then commit bun.lock.",
          );
        }
        throw error;
      }
    }

    // The seed needs only the migrated database, so it runs while the
    // servers boot rather than after them.
    const seeds = parsedArgs.seed && modeIncludesApi(mode);
    const stackEnv = {
      infraOffset,
      infraPorts,
      ports,
      rootDir: gitContext.currentRoot,
    };
    // Decided before the seed writes anything: only a fresh database, or one
    // still matching its seal, may be sealed again afterwards.
    const sealTrusted =
      seeds &&
      isSealTrusted(
        parseSealStatus(runCommandText(buildSealCheckStep(stackEnv))),
      );
    if (seeds) {
      backgroundSteps.push(
        processGroupValue(
          startBackgroundStep(
            buildSeedStep({
              infraOffset,
              infraPorts,
              ports,
              rootDir: gitContext.currentRoot,
            }),
            gitContext.currentRoot,
          ),
        ),
      );
    }

    const primaryChildren = startSteps(persistentSteps.primary);
    await waitForReadinessChecks(primaryChildren, readinessChecks.primary);

    const secondaryChildren = startSteps(persistentSteps.secondary);
    await waitForReadinessChecks(secondaryChildren, readinessChecks.secondary);

    for (const step of backgroundSteps) {
      await finishBackgroundStep(step);
    }
    if (sealTrusted) {
      runStep(buildSealStep(stackEnv));
    } else if (seeds) {
      rmSync(devStatePath(gitContext.currentRoot, SEAL_FILE), { force: true });
      console.warn(
        "This database held content that did not come from the seed, so it is not sealed and its screenshots cannot be attached to pull requests. `bun run agent:reset` recreates it from the seed.",
      );
    }

    writeDevRuntime(gitContext.currentRoot, {
      apiUrl: modeIncludesApi(mode) ? publicApiUrlForPort(ports.api) : null,
      dockerProject: modeIncludesApi(mode) ? dockerProject : null,
      infraOffset,
      mode,
      ownerPid,
      pid: process.pid,
      seeded: seeds,
      startedAt: Temporal.Now.instant().toString(),
      webUrl: modeIncludesWeb(mode) ? webUrlForPort(ports.web) : null,
    });

    if (browserWillOpen && !openBrowser(webUrlForPort(ports.web))) {
      console.warn(
        "Could not auto-open the browser; open the printed web URL manually.",
      );
    }

    printSummary({
      browserWillOpen,
      infraOffset,
      infraOffsetSource: resolvedInfraOffset.source,
      infraPorts,
      preparedEnvFiles,
      mode,
      offset: resolvedOffset,
      offsetSource,
      ports,
      rootDir: gitContext.currentRoot,
    });

    const firstExit = await Promise.race(
      children.map(async ({ child, label }) => {
        await child.exited;
        return { exitCode: childExitStatus(child), label };
      }),
    );
    console.error(
      `${firstExit.label} exited with code ${String(firstExit.exitCode)}; shutting down the dev runner.`,
    );
    await shutdown(firstExit.exitCode);
  } catch (error) {
    // The signal handler owns cleanup and the exit code for interrupted startup.
    if (isDevRunnerShutdownSignal(error)) {
      return;
    }
    await cleanup();
    throw error;
  }
};

type RunMainOptions = {
  exit: (code: number) => void;
  report: (message: string) => void;
  run: () => Promise<void>;
};

export const runMainAndExit = async ({ exit, report, run }: RunMainOptions) => {
  try {
    await run();
  } catch (error) {
    // The exit code must survive any failure while reporting.
    const reported = Result.try(() => report(formatErrorChain(error)));
    if (reported.isErr()) {
      Result.try(() =>
        report("Dev runner failed; the error is unreadable."),
      ).unwrapOr(undefined);
    }
    exit(1);
  }
};

if (import.meta.main) {
  await runMainAndExit({
    exit: (code) => process.exit(code),
    report: console.error,
    run: main,
  });
}
