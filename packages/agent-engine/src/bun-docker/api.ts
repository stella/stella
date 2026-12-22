/**
 * Minimal Docker Engine API client over a unix socket, using bun's native
 * `fetch({ unix })`. The whole point of this module is to avoid dockerode: its
 * container-attach path upgrades the HTTP connection (Connection: Upgrade →
 * 101 → raw socket hijack), and bun's `node:http` client does not emit the
 * `'upgrade'` event that hijack relies on, so dockerode's streaming exec fails
 * under bun.
 *
 * We sidestep that entirely: Docker's `POST /exec/{id}/start` returns the
 * multiplexed output as an ordinary chunked 200 response body when the request
 * is NOT hijacked. bun's `fetch` streams that body fine. The only cost is no
 * writable stdin over exec — which the harness adapters already handle by
 * advertising `writableStdin: false` and delivering the prompt via a file.
 */

import { TaggedError } from "better-result";
import { setTimeout as delay } from "node:timers/promises";

import { readBodyTextWithIdleDeadline } from "@stll/fetch/body-reader";

/** A Docker Engine API call failed (non-2xx, malformed response, …). */
export class DockerApiError extends TaggedError("DockerApiError")<{
  message: string;
}> {}

/** A demultiplexed frame from Docker's non-TTY exec stream. */
export type ExecFrame = { stream: "stdout" | "stderr"; data: Uint8Array };

export type DockerConn = { socketPath: string };

const DOCKER_REQUEST_TIMEOUT_MS = 30_000;
const DOCKER_EXEC_TIMEOUT_MS = 15 * 60_000;
const DOCKER_IMAGE_PULL_TIMEOUT_MS = 10 * 60_000;
const MAX_DOCKER_PROGRESS_LINE_CHARS = 1024 * 1024;

const UNSAFE_DOCKER_NETWORK_MODES: ReadonlySet<string> = new Set([
  "bridge",
  "default",
  "host",
  "none",
]);
const USER_DEFINED_DOCKER_NETWORK_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u;

/**
 * A Docker network mode proven to name a user-defined network rather than a
 * built-in or shared container namespace.
 */
export class UserDefinedDockerNetwork {
  readonly name: string;

  private constructor(name: string) {
    this.name = name;
  }

  static parse(name: string): UserDefinedDockerNetwork {
    const normalized = name.trim();
    if (
      normalized !== name ||
      !USER_DEFINED_DOCKER_NETWORK_NAME.test(normalized) ||
      UNSAFE_DOCKER_NETWORK_MODES.has(normalized.toLowerCase())
    ) {
      throw new DockerApiError({
        message: `Docker network mode must name a safe user-defined network; received ${JSON.stringify(name)}`,
      });
    }
    return new UserDefinedDockerNetwork(normalized);
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const dockerUrl = (path: string): string => `http://docker${path}`;

// bun's fetch accepts a `unix` socket path; the types ship with bun-types.
type BunFetchInit = RequestInit & { unix?: string };

type SendOptions = {
  body?: unknown;
  signal?: AbortSignal;
};

const send = async (
  conn: DockerConn,
  method: string,
  path: string,
  options: SendOptions = {},
): Promise<Response> => {
  const init: BunFetchInit = {
    method,
    unix: conn.socketPath,
    signal: options.signal ?? AbortSignal.timeout(DOCKER_REQUEST_TIMEOUT_MS),
    ...(options.body === undefined
      ? {}
      : {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(options.body),
        }),
  };
  return await fetch(dockerUrl(path), init);
};

const ensureOk = async (
  res: Response,
  what: string,
  detail?: string,
): Promise<Response> => {
  if (res.ok) {
    return res;
  }
  throw new DockerApiError({
    message: `Docker API ${what} → HTTP ${res.status}: ${detail ?? (await res.text())}`,
  });
};

const sendJson = async (
  conn: DockerConn,
  method: string,
  path: string,
  body?: unknown,
): Promise<unknown> => {
  const res = await ensureOk(
    await send(conn, method, path, { body }),
    `${method} ${path}`,
  );
  const text = await res.text();
  return text ? JSON.parse(text) : undefined;
};

/** Read a required string `Id` from a Docker API JSON response. */
const readId = (value: unknown): string => {
  if (isRecord(value) && typeof value["Id"] === "string") {
    return value["Id"];
  }
  throw new DockerApiError({
    message: "Docker API response missing a string `Id`",
  });
};

/**
 * Demultiplex Docker's 8-byte-framed non-TTY stream into stdout/stderr frames.
 * @yields one {@link ExecFrame} per whole Docker stream frame.
 */
export async function* demuxExecStream(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<ExecFrame> {
  const headerBuf = new Uint8Array(8);
  const headerView = new DataView(headerBuf.buffer);
  let headerLen = 0;
  let frameStream: "stdout" | "stderr" = "stdout";
  let frameExpectedSize = 0;
  let frameChunks: Uint8Array[] = [];
  let frameBytesReceived = 0;

  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (value && value.length > 0) {
        let offset = 0;
        while (offset < value.length) {
          if (headerLen < 8) {
            const need = 8 - headerLen;
            const take = Math.min(need, value.length - offset);
            headerBuf.set(value.subarray(offset, offset + take), headerLen);
            headerLen += take;
            offset += take;
            if (headerLen < 8) {
              break;
            }
            const streamType = headerView.getUint8(0);
            if (streamType !== 1 && streamType !== 2) {
              throw new DockerApiError({
                message: `Docker exec stream returned invalid stream type ${streamType}`,
              });
            }
            frameStream = streamType === 2 ? "stderr" : "stdout";
            frameExpectedSize = headerView.getUint32(4, false);
            frameChunks = [];
            frameBytesReceived = 0;
            if (frameExpectedSize === 0) {
              headerLen = 0;
              yield { stream: frameStream, data: new Uint8Array(0) };
              continue;
            }
          }

          const remaining = frameExpectedSize - frameBytesReceived;
          const available = value.length - offset;
          if (frameBytesReceived === 0 && available >= remaining) {
            const data = value.slice(offset, offset + remaining);
            offset += remaining;
            headerLen = 0;
            yield { stream: frameStream, data };
            continue;
          }

          const take = Math.min(remaining, available);
          frameChunks.push(value.subarray(offset, offset + take));
          frameBytesReceived += take;
          offset += take;

          if (frameBytesReceived === frameExpectedSize) {
            const data = new Uint8Array(frameExpectedSize);
            let pos = 0;
            for (const part of frameChunks) {
              data.set(part, pos);
              pos += part.length;
            }
            frameChunks = [];
            frameBytesReceived = 0;
            headerLen = 0;
            yield { stream: frameStream, data };
          }
        }
      }
      if (done) {
        break;
      }
    }
    const incompleteBytes = headerLen + frameBytesReceived;
    if (incompleteBytes > 0) {
      throw new DockerApiError({
        message: `Docker exec stream ended with ${incompleteBytes} incomplete frame bytes`,
      });
    }
  } finally {
    await reader.cancel().catch(() => {
      // Stream may already be closed when unwinding.
    });
    reader.releaseLock();
  }
}

export type ExecCreateInput = {
  cmd: string[];
  workingDir: string;
  env: string[];
};

/** Create an exec instance in a container; returns its exec id. */
export const createExec = async (
  conn: DockerConn,
  containerId: string,
  input: ExecCreateInput,
): Promise<string> =>
  readId(
    await sendJson(conn, "POST", `/containers/${containerId}/exec`, {
      Cmd: input.cmd,
      AttachStdout: true,
      AttachStderr: true,
      WorkingDir: input.workingDir,
      Env: input.env,
    }),
  );

/** Start an exec non-hijacked and return the streaming multiplexed body. */
export const startExecStream = async (
  conn: DockerConn,
  execId: string,
  signal?: AbortSignal,
): Promise<ReadableStream<Uint8Array>> => {
  const init: BunFetchInit = {
    method: "POST",
    unix: conn.socketPath,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ Detach: false, Tty: false }),
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(DOCKER_EXEC_TIMEOUT_MS)])
      : AbortSignal.timeout(DOCKER_EXEC_TIMEOUT_MS),
  };
  const res = await ensureOk(
    await fetch(dockerUrl(`/exec/${execId}/start`), init),
    `POST /exec/${execId}/start`,
  );
  if (!res.body) {
    throw new DockerApiError({
      message: "Docker exec start returned no response body",
    });
  }
  return res.body;
};

/** Exit code of a finished exec (Docker reports null while still running). */
export const inspectExecExitCode = async (
  conn: DockerConn,
  execId: string,
): Promise<number> => {
  const info = await sendJson(conn, "GET", `/exec/${execId}/json`);
  const exitCode = isRecord(info) ? info["ExitCode"] : undefined;
  if (typeof exitCode === "number") {
    return exitCode;
  }
  throw new DockerApiError({
    message: `Docker exec ${execId} did not report a numeric exit code`,
  });
};

export const decodeFrames = (frames: Uint8Array[]): string =>
  new TextDecoder().decode(concatBytes(frames));

const concatBytes = (parts: Uint8Array[]): Uint8Array => {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};

// --- Container lifecycle ---------------------------------------------------

export type CreateContainerInput = {
  image: string;
  workdir: string;
  cmd: string[];
  env?: string[];
  hostGateway: boolean;
  /**
   * Pin the container onto a specific Docker network (maps to
   * `HostConfig.NetworkMode`). Omit to use the daemon default bridge.
   * Deployments that must constrain egress point this at a locked-down network
   * (e.g. an internal network fronted by an egress allowlist) so a run cannot
   * open arbitrary outbound connections and exfiltrate injected secrets.
   */
  networkMode?: UserDefinedDockerNetwork;
};

const CONTAINER_MEMORY_BYTES = 2 * 1024 * 1024 * 1024;
const CONTAINER_NANO_CPUS = 2_000_000_000;
const CONTAINER_PIDS_LIMIT = 256;
// Keep this in sync with the explicit UID/GID in docker/sandbox.Dockerfile.
const CONTAINER_AGENT_ID = 10_000;
const containerTmpfs = (workdir: string): Record<string, string> => ({
  "/home/agent": `rw,nosuid,nodev,noexec,size=256m,uid=${CONTAINER_AGENT_ID},gid=${CONTAINER_AGENT_ID},mode=0700`,
  "/tmp": `rw,nosuid,nodev,noexec,size=256m,uid=${CONTAINER_AGENT_ID},gid=${CONTAINER_AGENT_ID},mode=1777`,
  [workdir]: `rw,nosuid,nodev,size=1g,uid=${CONTAINER_AGENT_ID},gid=${CONTAINER_AGENT_ID},mode=0750`,
});

export const createContainer = async (
  conn: DockerConn,
  input: CreateContainerInput,
): Promise<string> => {
  // Re-parse at the Docker API boundary too. The class makes unsafe values a
  // TypeScript error, while this check also rejects forged/plain JS inputs.
  const networkMode = input.networkMode
    ? UserDefinedDockerNetwork.parse(input.networkMode.name).name
    : undefined;
  return readId(
    await sendJson(conn, "POST", "/containers/create", {
      Image: input.image,
      Cmd: input.cmd,
      Tty: false,
      WorkingDir: input.workdir,
      ...(input.env ? { Env: input.env } : {}),
      HostConfig: {
        // The image runs as a non-root user and needs no Linux capabilities.
        // Keep privilege escalation blocked even if model-authored code finds
        // a vulnerable executable inside the container.
        CapDrop: ["ALL"],
        Memory: CONTAINER_MEMORY_BYTES,
        NanoCpus: CONTAINER_NANO_CPUS,
        PidsLimit: CONTAINER_PIDS_LIMIT,
        ReadonlyRootfs: true,
        SecurityOpt: ["no-new-privileges"],
        Tmpfs: containerTmpfs(input.workdir),
        ...(input.hostGateway
          ? { ExtraHosts: ["host.docker.internal:host-gateway"] }
          : {}),
        ...(networkMode ? { NetworkMode: networkMode } : {}),
      },
    }),
  );
};

export const startContainer = async (
  conn: DockerConn,
  containerId: string,
): Promise<void> => {
  await ensureOk(
    await send(conn, "POST", `/containers/${containerId}/start`),
    `start ${containerId}`,
  );
};

export const inspectContainerRunning = async (
  conn: DockerConn,
  containerId: string,
  options: Pick<SendOptions, "signal"> = {},
): Promise<boolean | null> => {
  const res = await send(
    conn,
    "GET",
    `/containers/${containerId}/json`,
    options,
  );
  if (res.status === 404) {
    return null;
  }
  const info: unknown = await (
    await ensureOk(res, `inspect ${containerId}`)
  ).json();
  const state = isRecord(info) ? info["State"] : undefined;
  return isRecord(state) && state["Running"] === true;
};

export const stopContainer = async (
  conn: DockerConn,
  containerId: string,
): Promise<void> => {
  const res = await send(conn, "POST", `/containers/${containerId}/stop?t=5`);
  if (res.status === 304 || res.status === 404) {
    return;
  }
  await ensureOk(res, `stop ${containerId}`);
};

export const removeContainer = async (
  conn: DockerConn,
  containerId: string,
): Promise<void> => {
  const res = await send(
    conn,
    "DELETE",
    `/containers/${containerId}?force=true&v=true`,
  );
  if (res.status === 404) {
    return;
  }
  const detail =
    res.status === 409
      ? await readBodyTextWithIdleDeadline(res, {
          idleMs: DOCKER_REQUEST_TIMEOUT_MS,
          maxBytes: MAX_REMOVAL_CONFLICT_BYTES,
        })
      : undefined;
  if (detail !== undefined && REMOVAL_IN_PROGRESS.test(detail)) {
    // All inspections and pauses share one deadline, including a stalled socket.
    const signal = AbortSignal.timeout(REMOVAL_WAIT_MS);
    while (
      (await inspectContainerRunning(conn, containerId, { signal })) !== null
    ) {
      await delay(REMOVAL_POLL_INTERVAL_MS, undefined, { signal });
    }
    return;
  }
  await ensureOk(res, `remove ${containerId}`, detail);
};

const MAX_REMOVAL_CONFLICT_BYTES = 64 * 1024;
const REMOVAL_IN_PROGRESS = /removal of container .+ is already in progress/u;
const REMOVAL_POLL_INTERVAL_MS = 100;
const REMOVAL_WAIT_MS = 10_000;

export const imageExists = async (
  conn: DockerConn,
  image: string,
): Promise<boolean> => {
  const res = await send(
    conn,
    "GET",
    `/images/${encodeURIComponent(image)}/json`,
  );
  if (res.status === 404) {
    return false;
  }
  await ensureOk(res, `inspect image ${image}`);
  return true;
};

const parseProgressLine = (line: string): unknown => {
  try {
    return JSON.parse(line);
  } catch {
    // Non-JSON progress noise: ignore and keep scanning for an error object.
    return undefined;
  }
};

type InspectProgressLineOptions = {
  image: string;
  line: string;
};

const inspectProgressLine = ({
  image,
  line,
}: InspectProgressLineOptions): void => {
  if (line.length > MAX_DOCKER_PROGRESS_LINE_CHARS) {
    throw new DockerApiError({
      message: `Docker pull progress line exceeded ${MAX_DOCKER_PROGRESS_LINE_CHARS} characters for ${image}`,
    });
  }
  if (line.trim() === "") {
    return;
  }
  const parsed = parseProgressLine(line);
  if (isRecord(parsed) && typeof parsed["error"] === "string") {
    throw new DockerApiError({
      message: `Docker pull failed for ${image}: ${parsed["error"]}`,
    });
  }
};

/** Pull an image, draining the progress stream and surfacing pull errors. */
export const pullImage = async (
  conn: DockerConn,
  image: string,
): Promise<void> => {
  const res = await ensureOk(
    await send(
      conn,
      "POST",
      `/images/create?fromImage=${encodeURIComponent(image)}`,
      {
        signal: AbortSignal.timeout(DOCKER_IMAGE_PULL_TIMEOUT_MS),
      },
    ),
    `pull ${image}`,
  );
  // `/images/create` answers 200 immediately, then streams newline-delimited
  // JSON progress. A pull failure (auth, rate limit, missing tag) arrives as
  // an `{ "error": … }` object IN that body, not as a non-2xx status — so
  // draining without inspecting would silently succeed. Scan for the error.
  let pending = "";
  for await (const chunk of res.textStream()) {
    pending += chunk;
    for (;;) {
      const newlineIndex = pending.indexOf("\n");
      if (newlineIndex === -1) {
        break;
      }
      inspectProgressLine({ image, line: pending.slice(0, newlineIndex) });
      pending = pending.slice(newlineIndex + 1);
    }
    if (pending.length > MAX_DOCKER_PROGRESS_LINE_CHARS) {
      inspectProgressLine({ image, line: pending });
    }
  }
  inspectProgressLine({ image, line: pending });
};
