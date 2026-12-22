import { HocuspocusProvider } from "@hocuspocus/provider";
import { describe, expect, test } from "bun:test";
import { applyUpdate, Doc, encodeStateAsUpdate } from "yjs";

import {
  FOLIO_COLLAB_FLUSH_REQUEST_TYPE,
  FOLIO_COLLAB_FLUSH_RESPONSE_TYPE,
  FOLIO_COLLAB_GENERATION_RETRY_CLOSE_CODE,
  FOLIO_COLLAB_REDIS_RETRY_CLOSE_CODE,
} from "@stll/api-contract/folio-collab";
import type { FolioCollabSnapshotLoadResponse } from "@stll/api-contract/folio-collab";
import { FetchBoundaryError } from "@stll/errors";
import { parseCanonicalPresence } from "@stll/folio-core/controller/canonicalPresence";
import {
  CANONICAL_YJS_AUTHORITY,
  CANONICAL_YJS_AWARENESS_FIELD,
} from "@stll/folio-core/controller/canonicalYjsRoom";
import { createDocx, createEmptyDocument } from "@stll/folio-core/server";
import { waitForExternalState } from "@stll/property-testing/external-state";
import { rejectionOf } from "@stll/property-testing/rejection";
import { settledWithin } from "@stll/test-kit";

import { createCollabServer } from "./server";

/** The DOCX every test room is seeded from; its authority reads revision 0 from it. */
const TEST_SEED_DOCX_BASE64 = Buffer.from(
  await createDocx(createEmptyDocument({ initialText: "Seed." })),
).toBase64();

type FakeStellaApiOptions = {
  additionalRoomIds?: string[];
  canEdit?: boolean;
  generation?: number;
  /** `previous-release` answers heartbeats with `{ activeAt }` only. */
  heartbeatContract?: "current" | "previous-release";
  /** A reader token the API admits to the room but whose heartbeat it refuses. */
  heartbeatRefusedToken?: string;
  holdFirstStore?: boolean;
  initialSnapshotBase64?: string | null;
  loadFailureStatus?: number;
  /** A second participant's token that only ever reads the room. */
  readerToken?: string;
  refreshedToken?: string;
  refreshedTokenTtlMs?: number;
  replacementToken?: string;
  roomId?: string;
  token?: string;
  tokenExpiresAt?: string;
};

type FakeStellaApi = {
  authorizeRequests: () => number;
  authorizeRequestBodies: () => Record<string, unknown>[];
  destroy: () => Promise<void>;
  heartbeatRequestBodies: () => Record<string, unknown>[];
  latestSnapshotBase64: () => string | null;
  latestSnapshotRevision: () => number;
  loadRequestBodies: () => Record<string, unknown>[];
  refreshRequests: () => number;
  releaseFirstStore: () => void;
  revokeWriter: () => void;
  setCanEdit: (canEdit: boolean) => void;
  setGeneration: (generation: number) => void;
  setAuthorizedGeneration: (generation: number) => void;
  setLoadResponse: (response: FolioCollabSnapshotLoadResponse) => void;
  setStoreFailureStatus: (status: number | null) => void;
  snapshotAuthorizationHeaders: () => (string | null)[];
  storeRequestBodies: () => Record<string, unknown>[];
  storeRequests: () => number;
  url: string;
};

type AwarenessUserState = {
  user: {
    id: string;
    image: string | null;
    name: string;
  };
};

type RedisBackedCollabProcess = {
  destroy: () => Promise<void>;
  httpUrl: string;
  redisExtensionFirst: boolean;
  websocketUrl: string;
};

// The collaboration server runs in its own process, so its effects reach
// these clients over the network with no event of their own to await.
const waitFor = async (
  predicate: () => boolean | Promise<boolean>,
  description: string,
  timeoutMs = 3000,
) => {
  await waitForExternalState({ description, read: predicate, timeoutMs });
};

const requestBody = async (request: Request) => {
  const value = await request.json();
  if (typeof value !== "object" || value === null) {
    return {};
  }

  return Object.fromEntries(Object.entries(value));
};

const hasAwarenessUserName = (
  state: Record<string | number, unknown>,
  name: string,
): state is AwarenessUserState =>
  typeof state["user"] === "object" &&
  state["user"] !== null &&
  "id" in state["user"] &&
  "image" in state["user"] &&
  "name" in state["user"] &&
  typeof state["user"].id === "string" &&
  (state["user"].image === null || typeof state["user"].image === "string") &&
  state["user"].name === name;

const getTextContent = (doc: Doc, name: string) => doc.getText(name).toJSON();

const farFutureTokenExpiresAt = () =>
  new Date(Date.now() + 60 * 60 * 1000).toISOString();

const TEST_ROOM_ID = "00000000-0000-4000-8000-000000000001";
const TEST_ROOM_NAME = `{${TEST_ROOM_ID}}`;
const SECOND_TEST_ROOM_ID = "00000000-0000-4000-8000-000000000002";
const SECOND_TEST_ROOM_NAME = `{${SECOND_TEST_ROOM_ID}}`;
const TEST_SERVICE_TOKEN = "test_collaboration_service_token_32_chars";
const DOCKER_OPERATION_TIMEOUT_MS = 10_000;
const DOCKER_CLEANUP_TIMEOUT_MS = 250;

/** Counts stateless messages as the server receives them; this hook runs
 *  before the server's own `onStateless`, so a count proves arrival. */
const countReceivedStatelessMessages = (
  collabServer: Awaited<ReturnType<typeof createCollabServer>>,
) => {
  let received = 0;
  collabServer.hocuspocus.configuration.extensions.unshift({
    onStateless: async () => {
      await Promise.resolve();
      received += 1;
    },
  });
  return () => received;
};

const createFakeStellaApi = ({
  additionalRoomIds = [],
  canEdit = true,
  generation = 0,
  heartbeatContract = "current",
  heartbeatRefusedToken,
  holdFirstStore = false,
  initialSnapshotBase64 = null,
  loadFailureStatus,
  readerToken,
  refreshedToken = "collab_token_refreshed",
  refreshedTokenTtlMs = 60 * 60 * 1000,
  replacementToken,
  roomId = TEST_ROOM_ID,
  token = "collab_token_test",
  tokenExpiresAt = farFutureTokenExpiresAt(),
}: FakeStellaApiOptions = {}): FakeStellaApi => {
  const roomGenerations = new Map(
    [roomId, ...additionalRoomIds].map((acceptedRoomId) => [
      acceptedRoomId,
      generation,
    ]),
  );
  let authorizeRequests = 0;
  const authorizeRequestBodies: Record<string, unknown>[] = [];
  const heartbeatRequestBodies: Record<string, unknown>[] = [];
  const loadRequestBodies: Record<string, unknown>[] = [];
  let loadResponse: FolioCollabSnapshotLoadResponse | undefined;
  let latestSnapshotBase64 = initialSnapshotBase64;
  let latestSnapshotRevision = initialSnapshotBase64 === null ? 0 : 1;
  let refreshRequests = 0;
  const snapshotAuthorizationHeaders: (string | null)[] = [];
  const storeRequestBodies: Record<string, unknown>[] = [];
  let storeRequests = 0;
  let storeFailureStatus: number | null = null;
  let currentToken = token;
  let writerRevoked = false;
  let currentCanEdit = canEdit;
  let tokenGeneration = generation;
  const firstStoreGate = Promise.withResolvers<undefined>();
  let firstStoreHeld = holdFirstStore;

  const server = Bun.serve({
    fetch: async (request) => {
      const url = new URL(request.url);
      const body = await requestBody(request);

      if (writerRevoked && body["token"] === currentToken) {
        return Response.json({ message: "Access revoked" }, { status: 403 });
      }

      if (url.pathname === "/v1/folio-collab-rooms/authorize") {
        authorizeRequests += 1;
        authorizeRequestBodies.push(body);
        const requestToken = body["token"];
        const requestedRoomName = body["roomName"];
        const requestedRoomId = [...roomGenerations.keys()].find(
          (acceptedRoomId) => `{${acceptedRoomId}}` === requestedRoomName,
        );
        const isReader =
          (readerToken !== undefined && requestToken === readerToken) ||
          (heartbeatRefusedToken !== undefined &&
            requestToken === heartbeatRefusedToken);
        const tokenAuthorized =
          requestToken === token ||
          isReader ||
          (replacementToken !== undefined && requestToken === replacementToken);

        if (
          requestedRoomId === undefined ||
          !tokenAuthorized ||
          tokenGeneration !== roomGenerations.get(requestedRoomId)
        ) {
          return Response.json({ message: "Unauthorized" }, { status: 401 });
        }

        if (
          replacementToken !== undefined &&
          requestToken === replacementToken
        ) {
          currentToken = replacementToken;
        }

        return Response.json({
          canEdit: isReader ? false : currentCanEdit,
          generation: roomGenerations.get(requestedRoomId),
          roomId: requestedRoomId,
          roomName: requestedRoomName,
          tokenExpiresAt,
          userId: isReader ? "user_reader" : "user_test",
          userName: isReader ? "Reading user" : "Authorized user",
        });
      }

      if (url.pathname === "/v1/folio-collab-rooms/refresh-token") {
        refreshRequests += 1;

        if (
          !roomGenerations.has(String(body["roomId"])) ||
          body["token"] !== currentToken ||
          tokenGeneration !== roomGenerations.get(String(body["roomId"]))
        ) {
          return Response.json({ message: "Unauthorized" }, { status: 401 });
        }

        currentToken = refreshedToken;
        return Response.json({
          canEdit: currentCanEdit,
          generation: roomGenerations.get(String(body["roomId"])),
          token: refreshedToken,
          tokenExpiresAt: new Date(
            Date.now() + refreshedTokenTtlMs,
          ).toISOString(),
        });
      }

      if (url.pathname === "/v1/folio-collab-rooms/heartbeat") {
        heartbeatRequestBodies.push(body);
        if (
          heartbeatRefusedToken !== undefined &&
          body["token"] === heartbeatRefusedToken
        ) {
          return Response.json({ message: "Unauthorized" }, { status: 401 });
        }
        const isReader =
          readerToken !== undefined && body["token"] === readerToken;
        if (
          !roomGenerations.has(String(body["roomId"])) ||
          (body["token"] !== currentToken && !isReader)
        ) {
          return Response.json({ message: "Unauthorized" }, { status: 401 });
        }

        const activeAt = new Date().toISOString();
        return Response.json(
          heartbeatContract === "current" && body["includeCanEdit"] === true
            ? { activeAt, canEdit: isReader ? false : currentCanEdit }
            : { activeAt },
        );
      }

      if (url.pathname === "/v1/folio-collab-rooms/snapshot/load") {
        loadRequestBodies.push(body);
        snapshotAuthorizationHeaders.push(request.headers.get("authorization"));
        if (
          !roomGenerations.has(String(body["roomId"])) ||
          request.headers.get("authorization") !==
            `Bearer ${TEST_SERVICE_TOKEN}`
        ) {
          return Response.json({ message: "Unauthorized" }, { status: 401 });
        }
        if (loadFailureStatus !== undefined) {
          return Response.json(
            { message: "Snapshot load failed." },
            { status: loadFailureStatus },
          );
        }

        return Response.json(
          loadResponse ?? {
            generation: roomGenerations.get(String(body["roomId"])),
            loadOutcome: "loaded",
            seedDocxBase64: TEST_SEED_DOCX_BASE64,
            snapshotBase64: latestSnapshotBase64,
            snapshotRevision: latestSnapshotRevision,
          },
        );
      }

      if (url.pathname === "/v1/folio-collab-rooms/snapshot/store") {
        storeRequestBodies.push(body);
        snapshotAuthorizationHeaders.push(request.headers.get("authorization"));
        if (
          !roomGenerations.has(String(body["roomId"])) ||
          request.headers.get("authorization") !==
            `Bearer ${TEST_SERVICE_TOKEN}`
        ) {
          return Response.json({ message: "Unauthorized" }, { status: 401 });
        }

        const currentGeneration = roomGenerations.get(String(body["roomId"]));
        if (body["expectedGeneration"] !== currentGeneration) {
          return Response.json(
            { message: "Snapshot generation changed." },
            { status: 409 },
          );
        }

        if (storeFailureStatus !== null) {
          return Response.json(
            { message: "Snapshot store failed." },
            { status: storeFailureStatus },
          );
        }
        storeRequests += 1;
        if (firstStoreHeld) {
          firstStoreHeld = false;
          await firstStoreGate.promise;
        }
        if (body["expectedSnapshotRevision"] !== latestSnapshotRevision) {
          return Response.json(
            { message: "Snapshot revision changed." },
            { status: 428 },
          );
        }
        latestSnapshotBase64 =
          typeof body["snapshotBase64"] === "string"
            ? body["snapshotBase64"]
            : null;
        latestSnapshotRevision += 1;

        return Response.json({
          generation: currentGeneration,
          snapshotRevision: latestSnapshotRevision,
          storedAt: new Date().toISOString(),
        });
      }

      return Response.json({ message: "Not found" }, { status: 404 });
    },
    port: 0,
  });

  const port = server.port;
  if (port === undefined) {
    throw new Error("Fake stella API did not expose a listening port.");
  }

  return {
    authorizeRequests: () => authorizeRequests,
    authorizeRequestBodies: () => authorizeRequestBodies,
    destroy: async () => {
      firstStoreGate.resolve(undefined);
      await server.stop(true);
    },
    heartbeatRequestBodies: () => heartbeatRequestBodies,
    latestSnapshotBase64: () => latestSnapshotBase64,
    latestSnapshotRevision: () => latestSnapshotRevision,
    loadRequestBodies: () => loadRequestBodies,
    refreshRequests: () => refreshRequests,
    releaseFirstStore: () => firstStoreGate.resolve(undefined),
    revokeWriter: () => {
      writerRevoked = true;
    },
    setCanEdit: (nextCanEdit) => {
      currentCanEdit = nextCanEdit;
    },
    setAuthorizedGeneration: (nextGeneration) => {
      roomGenerations.set(roomId, nextGeneration);
      tokenGeneration = nextGeneration;
    },
    setGeneration: (nextGeneration) => {
      roomGenerations.set(roomId, nextGeneration);
    },
    setLoadResponse: (response) => {
      loadResponse = response;
      latestSnapshotBase64 = response.snapshotBase64;
      latestSnapshotRevision = response.snapshotRevision;
    },
    setStoreFailureStatus: (status) => {
      storeFailureStatus = status;
    },
    snapshotAuthorizationHeaders: () => snapshotAuthorizationHeaders,
    storeRequestBodies: () => storeRequestBodies,
    storeRequests: () => storeRequests,
    url: `http://127.0.0.1:${port}`,
  };
};

const createProvider = ({
  name,
  onClose,
  onStateless,
  token,
  url,
  ydoc,
}: {
  name: string;
  onClose?: (code: number) => void;
  onStateless?: (payload: string) => void;
  token: string;
  url: string;
  ydoc: Doc;
}) =>
  new HocuspocusProvider({
    document: ydoc,
    name,
    onClose: ({ event }) => onClose?.(event.code),
    onStateless: ({ payload }) => onStateless?.(payload),
    token,
    url,
  });

const redisTestUrl = process.env["STELLA_COLLAB_TEST_REDIS_URL"];
const redisContainerId = process.env["STELLA_COLLAB_TEST_REDIS_CONTAINER_ID"];

const requireRedisTestUrl = () => {
  if (redisTestUrl === undefined) {
    throw new Error("STELLA_COLLAB_TEST_REDIS_URL is required.");
  }

  return redisTestUrl;
};

type DockerCommandProcess = {
  readonly exitCode: number | null;
  exited: Promise<number>;
  kill: (signal?: number) => void;
  stderr: ReadableStream<Uint8Array>;
};

type RunDockerOptions = {
  action: "kill" | "start";
  cleanupTimeoutMs?: number;
  containerId: string;
  observed?: Promise<void>;
  spawn?: (args: string[]) => DockerCommandProcess;
  timeoutMs?: number;
};

const spawnDockerCommand = (args: string[]): DockerCommandProcess =>
  Bun.spawn(args, {
    stderr: "pipe",
    stdout: "ignore",
  });

const runDocker = async ({
  action,
  cleanupTimeoutMs = DOCKER_CLEANUP_TIMEOUT_MS,
  containerId,
  observed,
  spawn = spawnDockerCommand,
  timeoutMs = DOCKER_OPERATION_TIMEOUT_MS,
}: RunDockerOptions) => {
  // This test models an abrupt outage. Docker can leave its CLI pending after
  // Redis exits, so callers may prove the outage through the service boundary.
  const args =
    action === "kill"
      ? ["docker", "kill", "--signal", "KILL", containerId]
      : ["docker", "start", containerId];
  const dockerProcess = spawn(args);
  const commandCompleted = dockerProcess.exited.then(async (exitCode) => {
    const stderr = await new Response(dockerProcess.stderr).text();
    if (exitCode !== 0) {
      throw new Error(`docker ${action} failed: ${stderr}`);
    }
    return exitCode;
  });

  try {
    await settledWithin(
      Promise.race([
        commandCompleted,
        ...(observed === undefined ? [] : [observed]),
      ]),
      {
        description: `docker ${action}`,
        timeoutMs,
      },
    );
  } finally {
    if (dockerProcess.exitCode === null) {
      dockerProcess.kill(9);
      await settledWithin(dockerProcess.exited, {
        description: `docker ${action} cleanup`,
        timeoutMs: cleanupTimeoutMs,
        // swallow-ok: best-effort bounded wait for killed docker cleanup process
      }).catch(() => undefined);
    } else {
      await commandCompleted;
    }
  }
};

describe("Docker test operations", () => {
  test("continues after observing an outage when the Docker CLI hangs", async () => {
    const processExit = Promise.withResolvers<number>();
    const outageObserved = Promise.withResolvers<undefined>();
    const exitCode = null;
    let killSignal: number | undefined;

    const operation = runDocker({
      action: "kill",
      cleanupTimeoutMs: 1,
      containerId: "redis-test-container",
      observed: outageObserved.promise,
      spawn: () => ({
        get exitCode() {
          return exitCode;
        },
        exited: processExit.promise,
        kill: (signal) => {
          killSignal = signal;
        },
        stderr: new Blob([]).stream(),
      }),
      timeoutMs: 50,
    });

    outageObserved.resolve(undefined);
    await operation;

    expect(killSignal).toBe(9);
  });

  test("surfaces a Docker failure after outage observation wins", async () => {
    const stderrReadStarted = Promise.withResolvers<undefined>();
    const stderrRelease = Promise.withResolvers<undefined>();
    const stderr = new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        stderrReadStarted.resolve(undefined);
        await stderrRelease.promise;
        controller.enqueue(new TextEncoder().encode("daemon unavailable"));
        controller.close();
      },
    });
    const operation = runDocker({
      action: "kill",
      containerId: "redis-test-container",
      observed: Promise.resolve(undefined),
      spawn: () => ({
        exitCode: 1,
        exited: Promise.resolve(1),
        kill: () => {},
        stderr,
      }),
      timeoutMs: 50,
    });

    await stderrReadStarted.promise;
    stderrRelease.resolve(undefined);

    expect(await rejectionOf(operation)).toHaveProperty(
      "message",
      expect.stringContaining("docker kill failed: daemon unavailable"),
    );
  });
});

const spawnRedisBackedCollabProcess = async ({
  apiUrl,
  redisUrl,
}: {
  apiUrl: string;
  redisUrl: string;
}): Promise<RedisBackedCollabProcess> => {
  const subprocess = Bun.spawn(["bun", "server-test-process.ts"], {
    cwd: import.meta.dirname,
    env: {
      ...process.env,
      NODE_ENV: "test",
      STELLA_API_URL: apiUrl,
      STELLA_COLLAB_MODE: "redis",
      STELLA_COLLAB_REDIS_URL: redisUrl,
      STELLA_COLLAB_SERVICE_TOKEN: TEST_SERVICE_TOKEN,
    },
    stderr: "inherit",
    stdout: "pipe",
  });
  let outputBuffer = "";
  const startup = Promise.withResolvers<{
    port: number;
    redisExtensionFirst: boolean;
  }>();
  const outputDone = (async () => {
    const decoder = new TextDecoder();
    const reader = subprocess.stdout.getReader();
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) {
        return;
      }

      outputBuffer += decoder.decode(chunk.value, { stream: true });
      let newlineIndex = outputBuffer.indexOf("\n");
      while (newlineIndex >= 0) {
        const line = outputBuffer.slice(0, newlineIndex);
        outputBuffer = outputBuffer.slice(newlineIndex + 1);
        newlineIndex = outputBuffer.indexOf("\n");
        if (!line.startsWith("STELLA_COLLAB_TEST_READY ")) {
          continue;
        }

        const fields = line.split(" ");
        const parsedPort = Number(fields.at(1));
        if (!Number.isInteger(parsedPort) || parsedPort < 1) {
          continue;
        }
        startup.resolve({
          port: parsedPort,
          redisExtensionFirst: fields.at(2) === "true",
        });
      }
    }
  })();

  const startupTimeout = setTimeout(() => {
    startup.reject(
      new Error("Collaboration child process did not report its port."),
    );
  }, 10_000);
  const started = await (async () => {
    try {
      return await Promise.race([
        startup.promise,
        subprocess.exited.then(() => {
          throw new Error("Collaboration child process exited before startup.");
        }),
      ]);
    } catch (error) {
      if (subprocess.exitCode === null) {
        subprocess.kill();
      }
      await subprocess.exited;
      await outputDone;
      throw error;
    } finally {
      clearTimeout(startupTimeout);
    }
  })();

  return {
    destroy: async () => {
      if (subprocess.exitCode === null) {
        subprocess.kill();
      }
      await subprocess.exited;
      await outputDone;
    },
    httpUrl: `http://127.0.0.1:${String(started.port)}`,
    redisExtensionFirst: started.redisExtensionFirst,
    websocketUrl: `ws://127.0.0.1:${String(started.port)}`,
  };
};

const spawnRedisBackedCollabProcesses = async (options: {
  apiUrl: string;
  redisUrl: string;
}) => {
  const first = await spawnRedisBackedCollabProcess(options);
  try {
    const second = await spawnRedisBackedCollabProcess(options);
    return { first, second };
  } catch (error) {
    await first.destroy();
    throw error;
  }
};

const readinessStatus = async (server: RedisBackedCollabProcess) =>
  (await fetch(`${server.httpUrl}/readyz`)).status;

describe("collaboration server", () => {
  test("serves HTTP health and accepts a Bun WebSocket upgrade", async () => {
    const fakeApi = createFakeStellaApi();
    const collabServer = await createCollabServer({
      apiUrl: fakeApi.url,
      port: 0,
      serviceToken: TEST_SERVICE_TOKEN,
    });

    try {
      const response = await fetch(collabServer.httpUrl);
      expect(await response.text()).toBe("Welcome to Hocuspocus!");
      expect((await fetch(`${collabServer.httpUrl}/readyz`)).status).toBe(200);

      await settledWithin(
        new Promise<void>((resolve, reject) => {
          const websocket = new WebSocket(collabServer.websocketUrl);
          websocket.addEventListener("open", () => {
            websocket.close();
            resolve();
          });
          websocket.addEventListener("error", () => {
            reject(new Error("WebSocket failed to open."));
          });
        }),
        {
          description: "WebSocket to open",
          timeoutMs: 1000,
        },
      );
    } finally {
      await collabServer.destroy();
      await fakeApi.destroy();
    }
  });

  test("syncs Yjs document updates and awareness between two clients", async () => {
    const fakeApi = createFakeStellaApi();
    const collabServer = await createCollabServer({
      apiUrl: fakeApi.url,
      debounceMs: 20,
      maxDebounceMs: 100,
      port: 0,
      serviceToken: TEST_SERVICE_TOKEN,
    });

    const firstDoc = new Doc();
    const secondDoc = new Doc();
    const firstProvider = createProvider({
      name: TEST_ROOM_NAME,
      token: "collab_token_test",
      url: collabServer.websocketUrl,
      ydoc: firstDoc,
    });
    const secondProvider = createProvider({
      name: TEST_ROOM_NAME,
      token: "collab_token_test",
      url: collabServer.websocketUrl,
      ydoc: secondDoc,
    });

    try {
      await waitFor(
        () => firstProvider.isAuthenticated && secondProvider.isAuthenticated,
        "Providers did not authenticate.",
      );

      expect(fakeApi.authorizeRequestBodies()).toEqual([
        { roomName: TEST_ROOM_NAME, token: "collab_token_test" },
        { roomName: TEST_ROOM_NAME, token: "collab_token_test" },
      ]);
      expect(fakeApi.heartbeatRequestBodies()).toEqual([
        {
          roomId: TEST_ROOM_ID,
          token: "collab_token_test",
          includeCanEdit: true,
        },
      ]);
      await waitFor(
        () => fakeApi.loadRequestBodies().length === 1,
        "Server did not load the room snapshot.",
      );
      expect(fakeApi.loadRequestBodies()).toEqual([{ roomId: TEST_ROOM_ID }]);

      firstProvider.awareness?.setLocalStateField("user", {
        color: "#000000",
        id: "impersonated_user",
        image: "https://attacker.invalid/avatar.png",
        name: "First user",
      });

      firstProvider.awareness?.setLocalStateField(
        CANONICAL_YJS_AWARENESS_FIELD,
        {
          actor: "user_test:editor",
          instance: "first",
          clock: 1,
          rev: 0,
          selection: null,
          user: { name: "First user", color: "#000000" },
        },
      );
      const firstPresence = () =>
        secondProvider.awareness?.getStates().get(firstDoc.clientID);
      const canonical = () =>
        parseCanonicalPresence(
          firstPresence()?.[CANONICAL_YJS_AWARENESS_FIELD],
        );
      await waitFor(
        () => canonical() !== undefined,
        "Awareness state did not reach the second provider.",
      );
      const color = canonical()?.user.color;
      expect(color).toMatch(/^#[a-f0-9]{6}$/u);
      expect(color).not.toBe("#000000");
      expect(canonical()?.user.name).toBe("Authorized user");
      expect(firstPresence()?.["user"]).toMatchObject({
        color,
        id: "user_test",
        image: null,
        name: "Authorized user",
      });

      firstDoc.getText("body").insert(0, "hello collaborative folio");

      await waitFor(
        () => getTextContent(secondDoc, "body") === "hello collaborative folio",
        "Document update did not sync to the second provider.",
      );

      await waitFor(
        () => fakeApi.storeRequests() > 0,
        "Server did not persist a Yjs snapshot.",
      );

      const snapshotBase64 = fakeApi.latestSnapshotBase64();
      expect(snapshotBase64).not.toBeNull();

      const restoredDoc = new Doc();
      applyUpdate(restoredDoc, Buffer.from(snapshotBase64 ?? "", "base64"));
      expect(getTextContent(restoredDoc, "body")).toBe(
        "hello collaborative folio",
      );
      expect(fakeApi.storeRequestBodies()[0]).toMatchObject({
        expectedGeneration: 0,
        roomId: TEST_ROOM_ID,
      });
      expect(fakeApi.snapshotAuthorizationHeaders()).toEqual([
        `Bearer ${TEST_SERVICE_TOKEN}`,
        `Bearer ${TEST_SERVICE_TOKEN}`,
      ]);
      expect(fakeApi.authorizeRequests()).toBeGreaterThanOrEqual(2);
    } finally {
      firstProvider.destroy();
      secondProvider.destroy();
      firstDoc.destroy();
      secondDoc.destroy();
      await collabServer.destroy();
      await fakeApi.destroy();
    }
  });

  test("reconnects a writer when a heartbeat observes an edit-permission downgrade", async () => {
    const fakeApi = createFakeStellaApi();
    const collabServer = await createCollabServer({
      apiUrl: fakeApi.url,
      debounceMs: 20,
      maxDebounceMs: 100,
      port: 0,
      roomActivityHeartbeatIntervalMs: 20,
      serviceToken: TEST_SERVICE_TOKEN,
    });
    const closeCodes: number[] = [];
    const document = new Doc();
    const provider = createProvider({
      name: TEST_ROOM_NAME,
      onClose: (code) => {
        closeCodes.push(code);
      },
      token: "collab_token_test",
      url: collabServer.websocketUrl,
      ydoc: document,
    });

    try {
      await waitFor(
        () => provider.isAuthenticated,
        "Provider did not authenticate with edit permission.",
      );
      const heartbeatCountBeforeDowngrade =
        fakeApi.heartbeatRequestBodies().length;

      fakeApi.setCanEdit(false);

      await waitFor(
        () => closeCodes.length > 0,
        "Permission downgrade did not reconnect the collaboration client.",
      );
      expect(fakeApi.heartbeatRequestBodies().length).toBeGreaterThan(
        heartbeatCountBeforeDowngrade,
      );
    } finally {
      provider.destroy();
      document.destroy();
      await collabServer.destroy();
      await fakeApi.destroy();
    }
  });

  test.each(["downgrade", "revocation"])(
    "a heartbeat %s reconnects only the writer in a shared room",
    async (change) => {
      const fakeApi = createFakeStellaApi({
        readerToken: "collab_token_reader",
      });
      const collabServer = await createCollabServer({
        apiUrl: fakeApi.url,
        debounceMs: 20,
        maxDebounceMs: 100,
        port: 0,
        roomActivityHeartbeatIntervalMs: 20,
        serviceToken: TEST_SERVICE_TOKEN,
      });
      const writerCloses: number[] = [];
      const readerCloses: number[] = [];
      const writerDocument = new Doc();
      const readerDocument = new Doc();
      const writer = createProvider({
        name: TEST_ROOM_NAME,
        onClose: (code) => {
          writerCloses.push(code);
        },
        token: "collab_token_test",
        url: collabServer.websocketUrl,
        ydoc: writerDocument,
      });
      const reader = createProvider({
        name: TEST_ROOM_NAME,
        onClose: (code) => {
          readerCloses.push(code);
        },
        token: "collab_token_reader",
        url: collabServer.websocketUrl,
        ydoc: readerDocument,
      });

      try {
        await waitFor(
          () => writer.isAuthenticated && reader.isAuthenticated,
          "Writer and reader did not both authenticate.",
        );
        const heartbeatsWithBoth = fakeApi.heartbeatRequestBodies().length;
        await waitFor(
          () =>
            fakeApi.heartbeatRequestBodies().length > heartbeatsWithBoth + 4,
          "Room heartbeats did not run for both participants.",
        );
        expect({ writerCloses, readerCloses }).toEqual({
          writerCloses: [],
          readerCloses: [],
        });

        if (change === "revocation") {
          fakeApi.revokeWriter();
        } else {
          fakeApi.setCanEdit(false);
        }

        await waitFor(
          () => writerCloses.length > 0,
          "The permission change did not reconnect the writer.",
        );
        expect(writerCloses.at(0)).toBe(
          FOLIO_COLLAB_GENERATION_RETRY_CLOSE_CODE,
        );
        const heartbeatsAfterChange = fakeApi.heartbeatRequestBodies().length;
        await waitFor(
          () =>
            fakeApi.heartbeatRequestBodies().length > heartbeatsAfterChange + 4,
          "Room heartbeats stopped after the permission change.",
        );
        expect(readerCloses).toEqual([]);
      } finally {
        writer.destroy();
        reader.destroy();
        writerDocument.destroy();
        readerDocument.destroy();
        await collabServer.destroy();
        await fakeApi.destroy();
      }
    },
  );

  test("authenticates and keeps a room open against an API of the previous release", async () => {
    const fakeApi = createFakeStellaApi({
      heartbeatContract: "previous-release",
    });
    const collabServer = await createCollabServer({
      apiUrl: fakeApi.url,
      debounceMs: 20,
      maxDebounceMs: 100,
      port: 0,
      roomActivityHeartbeatIntervalMs: 20,
      serviceToken: TEST_SERVICE_TOKEN,
    });
    const closeCodes: number[] = [];
    const document = new Doc();
    const provider = createProvider({
      name: TEST_ROOM_NAME,
      onClose: (code) => {
        closeCodes.push(code);
      },
      token: "collab_token_test",
      url: collabServer.websocketUrl,
      ydoc: document,
    });

    try {
      await waitFor(
        () => provider.isAuthenticated,
        "Provider did not authenticate against a previous-release API.",
      );
      const heartbeatsAfterAuthentication =
        fakeApi.heartbeatRequestBodies().length;
      await waitFor(
        () =>
          fakeApi.heartbeatRequestBodies().length >
          heartbeatsAfterAuthentication + 2,
        "Room heartbeats stopped against a previous-release API.",
      );
      expect(closeCodes).toEqual([]);
    } finally {
      provider.destroy();
      document.destroy();
      await collabServer.destroy();
      await fakeApi.destroy();
    }
  });

  test("reconnects an admitted writer when another socket authenticates after a downgrade", async () => {
    const fakeApi = createFakeStellaApi();
    const collabServer = await createCollabServer({
      apiUrl: fakeApi.url,
      debounceMs: 20,
      maxDebounceMs: 100,
      port: 0,
      // No heartbeat runs during the test: only the second authentication can
      // reveal the downgrade.
      roomActivityHeartbeatIntervalMs: 60_000,
      serviceToken: TEST_SERVICE_TOKEN,
    });
    const closeCodes: number[] = [];
    const writerDocument = new Doc();
    const readerDocument = new Doc();
    const writer = createProvider({
      name: TEST_ROOM_NAME,
      onClose: (code) => {
        closeCodes.push(code);
      },
      token: "collab_token_test",
      url: collabServer.websocketUrl,
      ydoc: writerDocument,
    });
    let reader: ReturnType<typeof createProvider> | undefined;

    try {
      await waitFor(
        () => writer.isAuthenticated,
        "Writer did not authenticate with edit permission.",
      );

      fakeApi.setCanEdit(false);
      reader = createProvider({
        name: TEST_ROOM_NAME,
        token: "collab_token_test",
        url: collabServer.websocketUrl,
        ydoc: readerDocument,
      });

      await waitFor(
        () => closeCodes.length > 0,
        "A second authentication after the downgrade left the writer connected.",
      );
    } finally {
      reader?.destroy();
      writer.destroy();
      readerDocument.destroy();
      writerDocument.destroy();
      await collabServer.destroy();
      await fakeApi.destroy();
    }
  });

  test("acknowledges a publication flush only after storing the current cut", async () => {
    const fakeApi = createFakeStellaApi();
    const collabServer = await createCollabServer({
      apiUrl: fakeApi.url,
      debounceMs: 10_000,
      maxDebounceMs: 10_000,
      port: 0,
      serviceToken: TEST_SERVICE_TOKEN,
    });
    const document = new Doc();
    const requestId = "00000000-0000-4000-8000-000000000099";
    let acknowledged = false;
    const provider = createProvider({
      name: TEST_ROOM_NAME,
      onStateless: (payload) => {
        if (
          payload ===
          JSON.stringify({
            requestId,
            snapshotRevision: 1,
            type: FOLIO_COLLAB_FLUSH_RESPONSE_TYPE,
          })
        ) {
          acknowledged = true;
        }
      },
      token: "collab_token_test",
      url: collabServer.websocketUrl,
      ydoc: document,
    });

    try {
      await waitFor(
        () => provider.isAuthenticated,
        "Provider did not authenticate.",
      );
      document.getText("body").insert(0, "publish this cut");
      provider.flushPendingUpdates();
      provider.sendStateless(
        JSON.stringify({
          requestId,
          type: FOLIO_COLLAB_FLUSH_REQUEST_TYPE,
        }),
      );
      await waitFor(
        () => acknowledged,
        "Collaboration server did not acknowledge the flush.",
      );
      expect(fakeApi.storeRequests()).toBe(1);
      const snapshotBase64 = fakeApi.latestSnapshotBase64();
      const restored = new Doc();
      applyUpdate(restored, Buffer.from(snapshotBase64 ?? "", "base64"));
      expect(getTextContent(restored, "body")).toBe("publish this cut");
      restored.destroy();
    } finally {
      provider.destroy();
      document.destroy();
      await collabServer.destroy();
      await fakeApi.destroy();
    }
  });

  test("serializes overlapping stores before acknowledging the latest cut", async () => {
    const fakeApi = createFakeStellaApi({ holdFirstStore: true });
    const collabServer = await createCollabServer({
      apiUrl: fakeApi.url,
      debounceMs: 10_000,
      maxDebounceMs: 10_000,
      port: 0,
      serviceToken: TEST_SERVICE_TOKEN,
    });
    const document = new Doc();
    const firstRequestId = "00000000-0000-4000-8000-000000000091";
    const secondRequestId = "00000000-0000-4000-8000-000000000092";
    const acknowledgements = new Set<string>();
    const provider = createProvider({
      name: TEST_ROOM_NAME,
      onStateless: (payload) => {
        const parsed: unknown = JSON.parse(payload);
        if (
          typeof parsed === "object" &&
          parsed !== null &&
          "requestId" in parsed &&
          typeof parsed.requestId === "string"
        ) {
          acknowledgements.add(parsed.requestId);
        }
      },
      token: "collab_token_test",
      url: collabServer.websocketUrl,
      ydoc: document,
    });

    try {
      await waitFor(
        () => provider.isAuthenticated,
        "Provider did not authenticate.",
      );
      document.getText("body").insert(0, "first");
      provider.flushPendingUpdates();
      provider.sendStateless(
        JSON.stringify({
          requestId: firstRequestId,
          type: FOLIO_COLLAB_FLUSH_REQUEST_TYPE,
        }),
      );
      await waitFor(
        () => fakeApi.storeRequests() === 1,
        "First snapshot store did not start.",
      );

      document.getText("body").insert(5, " second");
      provider.flushPendingUpdates();
      provider.sendStateless(
        JSON.stringify({
          requestId: secondRequestId,
          type: FOLIO_COLLAB_FLUSH_REQUEST_TYPE,
        }),
      );
      await Bun.sleep(50);
      expect(fakeApi.storeRequests()).toBe(1);

      fakeApi.releaseFirstStore();
      await waitFor(
        () => fakeApi.storeRequests() === 2 && acknowledgements.size === 2,
        "Queued snapshot store did not finish.",
      );

      const restored = new Doc();
      applyUpdate(
        restored,
        Buffer.from(fakeApi.latestSnapshotBase64() ?? "", "base64"),
      );
      expect(getTextContent(restored, "body")).toBe("first second");
      restored.destroy();
    } finally {
      fakeApi.releaseFirstStore();
      provider.destroy();
      document.destroy();
      await collabServer.destroy();
      await fakeApi.destroy();
    }
  });

  test("shares one waiting store among flushes that arrive while a store runs", async () => {
    const fakeApi = createFakeStellaApi({ holdFirstStore: true });
    const collabServer = await createCollabServer({
      apiUrl: fakeApi.url,
      debounceMs: 10_000,
      maxDebounceMs: 10_000,
      port: 0,
      serviceToken: TEST_SERVICE_TOKEN,
    });
    const document = new Doc();
    const requestIds = Array.from(
      { length: 6 },
      (_, index) => `00000000-0000-4000-8000-00000000008${String(index)}`,
    );
    const acknowledgements = new Set<string>();
    const provider = createProvider({
      name: TEST_ROOM_NAME,
      onStateless: (payload) => {
        const parsed: unknown = JSON.parse(payload);
        if (
          typeof parsed === "object" &&
          parsed !== null &&
          "requestId" in parsed &&
          typeof parsed.requestId === "string"
        ) {
          acknowledgements.add(parsed.requestId);
        }
      },
      token: "collab_token_test",
      url: collabServer.websocketUrl,
      ydoc: document,
    });
    const requestFlush = (requestId: string) => {
      provider.sendStateless(
        JSON.stringify({ requestId, type: FOLIO_COLLAB_FLUSH_REQUEST_TYPE }),
      );
    };
    const receivedFlushes = countReceivedStatelessMessages(collabServer);

    try {
      await waitFor(
        () => provider.isAuthenticated,
        "Provider did not authenticate.",
      );
      document.getText("body").insert(0, "first");
      provider.flushPendingUpdates();
      const [firstRequestId, ...laterRequestIds] = requestIds;
      requestFlush(firstRequestId ?? "");
      await waitFor(
        () => fakeApi.storeRequests() === 1,
        "First snapshot store did not start.",
      );

      document.getText("body").insert(5, " later");
      provider.flushPendingUpdates();
      for (const requestId of laterRequestIds) {
        requestFlush(requestId);
      }
      await waitFor(
        () => receivedFlushes() === requestIds.length,
        "The server did not receive every flush request.",
      );
      fakeApi.releaseFirstStore();
      await waitFor(
        () => acknowledgements.size === requestIds.length,
        "Not every flush was acknowledged.",
      );

      expect(fakeApi.storeRequests()).toBe(2);
      const restored = new Doc();
      applyUpdate(
        restored,
        Buffer.from(fakeApi.latestSnapshotBase64() ?? "", "base64"),
      );
      expect(getTextContent(restored, "body")).toBe("first later");
      restored.destroy();
    } finally {
      fakeApi.releaseFirstStore();
      provider.destroy();
      document.destroy();
      await collabServer.destroy();
      await fakeApi.destroy();
    }
  });

  test("ignores a flush request from a read-only session", async () => {
    const fakeApi = createFakeStellaApi({ readerToken: "collab_token_reader" });
    const collabServer = await createCollabServer({
      apiUrl: fakeApi.url,
      debounceMs: 10_000,
      maxDebounceMs: 10_000,
      port: 0,
      serviceToken: TEST_SERVICE_TOKEN,
    });
    const readerDocument = new Doc();
    const writerDocument = new Doc();
    const readerRequestId = "00000000-0000-4000-8000-000000000078";
    const writerRequestId = "00000000-0000-4000-8000-000000000079";
    const readerAcknowledgements: string[] = [];
    const writerAcknowledgements: string[] = [];
    const acknowledgedRequestId = (payload: string) => {
      const parsed: unknown = JSON.parse(payload);
      return typeof parsed === "object" &&
        parsed !== null &&
        "requestId" in parsed &&
        typeof parsed.requestId === "string"
        ? parsed.requestId
        : null;
    };
    const reader = createProvider({
      name: TEST_ROOM_NAME,
      onStateless: (payload) => {
        const requestId = acknowledgedRequestId(payload);
        if (requestId !== null) {
          readerAcknowledgements.push(requestId);
        }
      },
      token: "collab_token_reader",
      url: collabServer.websocketUrl,
      ydoc: readerDocument,
    });
    const writer = createProvider({
      name: TEST_ROOM_NAME,
      onStateless: (payload) => {
        const requestId = acknowledgedRequestId(payload);
        if (requestId !== null) {
          writerAcknowledgements.push(requestId);
        }
      },
      token: "collab_token_test",
      url: collabServer.websocketUrl,
      ydoc: writerDocument,
    });
    const receivedFlushes = countReceivedStatelessMessages(collabServer);

    try {
      await waitFor(
        () => reader.isAuthenticated && writer.isAuthenticated,
        "Reader and writer did not both authenticate.",
      );
      reader.sendStateless(
        JSON.stringify({
          requestId: readerRequestId,
          type: FOLIO_COLLAB_FLUSH_REQUEST_TYPE,
        }),
      );
      await waitFor(
        () => receivedFlushes() === 1,
        "The server did not receive the reader's flush request.",
      );
      // A store the reader started would now run ahead of the writer's flush,
      // which would then need a second store of its own.
      writer.sendStateless(
        JSON.stringify({
          requestId: writerRequestId,
          type: FOLIO_COLLAB_FLUSH_REQUEST_TYPE,
        }),
      );
      await waitFor(
        () => writerAcknowledgements.includes(writerRequestId),
        "The writer's flush was not acknowledged.",
      );

      expect(fakeApi.storeRequests()).toBe(1);
      expect(readerAcknowledgements).toEqual([]);
    } finally {
      reader.destroy();
      writer.destroy();
      readerDocument.destroy();
      writerDocument.destroy();
      await collabServer.destroy();
      await fakeApi.destroy();
    }
  });

  test("merges and retries when another replica advances the durable snapshot", async () => {
    const fakeApi = createFakeStellaApi({ holdFirstStore: true });
    const firstServer = await createCollabServer({
      apiUrl: fakeApi.url,
      debounceMs: 10_000,
      maxDebounceMs: 10_000,
      port: 0,
      serviceToken: TEST_SERVICE_TOKEN,
    });
    const secondServer = await createCollabServer({
      apiUrl: fakeApi.url,
      debounceMs: 10_000,
      maxDebounceMs: 10_000,
      port: 0,
      serviceToken: TEST_SERVICE_TOKEN,
    });
    const firstDocument = new Doc();
    const secondDocument = new Doc();
    const acknowledgements = new Set<string>();
    const firstRequestId = "00000000-0000-4000-8000-000000000093";
    const secondRequestId = "00000000-0000-4000-8000-000000000094";
    const recordAcknowledgement = (payload: string) => {
      const parsed: unknown = JSON.parse(payload);
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        "requestId" in parsed &&
        typeof parsed.requestId === "string"
      ) {
        acknowledgements.add(parsed.requestId);
      }
    };
    const firstProvider = createProvider({
      name: TEST_ROOM_NAME,
      onStateless: recordAcknowledgement,
      token: "collab_token_test",
      url: firstServer.websocketUrl,
      ydoc: firstDocument,
    });
    const secondProvider = createProvider({
      name: TEST_ROOM_NAME,
      onStateless: recordAcknowledgement,
      token: "collab_token_test",
      url: secondServer.websocketUrl,
      ydoc: secondDocument,
    });

    try {
      await waitFor(
        () => firstProvider.isAuthenticated && secondProvider.isAuthenticated,
        "Providers did not authenticate across replicas.",
      );
      firstDocument.getText("firstReplica").insert(0, "first");
      firstProvider.flushPendingUpdates();
      firstProvider.sendStateless(
        JSON.stringify({
          requestId: firstRequestId,
          type: FOLIO_COLLAB_FLUSH_REQUEST_TYPE,
        }),
      );
      await waitFor(
        () => fakeApi.storeRequestBodies().length === 1,
        "First replica snapshot store did not start.",
      );

      secondDocument.getText("secondReplica").insert(0, "second");
      secondProvider.flushPendingUpdates();
      secondProvider.sendStateless(
        JSON.stringify({
          requestId: secondRequestId,
          type: FOLIO_COLLAB_FLUSH_REQUEST_TYPE,
        }),
      );
      await waitFor(
        () => acknowledgements.has(secondRequestId),
        "Second replica snapshot was not acknowledged.",
      );

      fakeApi.releaseFirstStore();
      await waitFor(
        () => acknowledgements.has(firstRequestId),
        "Stale first replica did not merge and retry.",
      );

      expect(fakeApi.latestSnapshotRevision()).toBe(2);
      expect(
        fakeApi
          .storeRequestBodies()
          .map((body) => body["expectedSnapshotRevision"]),
      ).toEqual([0, 0, 1]);
      const restored = new Doc();
      applyUpdate(
        restored,
        Buffer.from(fakeApi.latestSnapshotBase64() ?? "", "base64"),
      );
      expect(getTextContent(restored, "firstReplica")).toBe("first");
      expect(getTextContent(restored, "secondReplica")).toBe("second");
      restored.destroy();
    } finally {
      fakeApi.releaseFirstStore();
      firstProvider.destroy();
      secondProvider.destroy();
      firstDocument.destroy();
      secondDocument.destroy();
      await firstServer.destroy();
      await secondServer.destroy();
      await fakeApi.destroy();
    }
  }, 15_000);

  test("rejoins a refused room in its new generation before saving document content", async () => {
    const fakeApi = createFakeStellaApi();
    fakeApi.setLoadResponse({
      generation: 1,
      loadOutcome: "rematerialize-from-docx",
      resetGeneration: 0,
      snapshotBase64: null,
      snapshotRevision: 0,
    });
    const collabServer = await createCollabServer({
      apiUrl: fakeApi.url,
      debounceMs: 20,
      maxDebounceMs: 100,
      port: 0,
      serviceToken: TEST_SERVICE_TOKEN,
    });
    const refusedDocument = new Doc();
    const closeCodes: number[] = [];
    const refusedProvider = createProvider({
      name: TEST_ROOM_NAME,
      onClose: (code) => {
        closeCodes.push(code);
      },
      token: "collab_token_test",
      url: collabServer.websocketUrl,
      ydoc: refusedDocument,
    });
    const reopenedDocument = new Doc();
    let reopenedProvider: HocuspocusProvider | undefined;

    try {
      await waitFor(
        () => closeCodes.includes(FOLIO_COLLAB_GENERATION_RETRY_CLOSE_CODE),
        "Refused initial load did not close the reset generation.",
      );
      refusedProvider.destroy();

      expect(fakeApi.storeRequestBodies()).toHaveLength(0);
      fakeApi.setAuthorizedGeneration(1);
      fakeApi.setLoadResponse({
        generation: 1,
        loadOutcome: "loaded",
        seedDocxBase64: TEST_SEED_DOCX_BASE64,
        snapshotBase64: null,
        snapshotRevision: 0,
      });
      reopenedProvider = createProvider({
        name: TEST_ROOM_NAME,
        token: "collab_token_test",
        url: collabServer.websocketUrl,
        ydoc: reopenedDocument,
      });
      await waitFor(
        () => reopenedProvider?.synced === true,
        "New generation did not reload the room.",
      );
      expect(fakeApi.loadRequestBodies()).toHaveLength(2);
      reopenedDocument.getText("body").insert(0, "saved document content");
      reopenedProvider.flushPendingUpdates();
      await waitFor(
        () => fakeApi.latestSnapshotRevision() === 1,
        "Reopened document content was not saved.",
      );
      expect(fakeApi.storeRequestBodies().at(0)).toMatchObject({
        expectedGeneration: 1,
        expectedSnapshotRevision: 0,
      });
      const restored = new Doc();
      applyUpdate(
        restored,
        Buffer.from(fakeApi.latestSnapshotBase64() ?? "", "base64"),
      );
      expect(getTextContent(restored, "body")).toBe("saved document content");
      restored.destroy();
    } finally {
      refusedProvider.destroy();
      reopenedProvider?.destroy();
      refusedDocument.destroy();
      reopenedDocument.destroy();
      await collabServer.destroy();
      await fakeApi.destroy();
    }
  });

  test("merges a concurrent replacement snapshot without closing its room", async () => {
    const fakeApi = createFakeStellaApi({ holdFirstStore: true });
    const collabServer = await createCollabServer({
      apiUrl: fakeApi.url,
      debounceMs: 20,
      maxDebounceMs: 100,
      port: 0,
      serviceToken: TEST_SERVICE_TOKEN,
    });
    const document = new Doc();
    const replacement = new Doc();
    replacement.getText("replacement").insert(0, "concurrent saved state");
    const closeCodes: number[] = [];
    const provider = createProvider({
      name: TEST_ROOM_NAME,
      onClose: (code) => {
        closeCodes.push(code);
      },
      token: "collab_token_test",
      url: collabServer.websocketUrl,
      ydoc: document,
    });

    try {
      await waitFor(
        () =>
          provider.isAuthenticated &&
          provider.synced &&
          fakeApi.loadRequestBodies().length === 1,
        "Provider did not load the room.",
      );
      document.getText("local").insert(0, "local state");
      provider.flushPendingUpdates();
      await waitFor(
        () => fakeApi.storeRequests() === 1,
        "First snapshot store did not start.",
      );
      fakeApi.setLoadResponse({
        generation: 0,
        loadOutcome: "loaded",
        seedDocxBase64: TEST_SEED_DOCX_BASE64,
        snapshotBase64: encodeStateAsUpdate(replacement).toBase64(),
        snapshotRevision: 1,
      });
      fakeApi.releaseFirstStore();
      await waitFor(
        () => fakeApi.latestSnapshotRevision() === 2,
        "Replacement snapshot was not merged and saved.",
      );
      await waitFor(
        () =>
          getTextContent(document, "replacement") === "concurrent saved state",
        "Replacement snapshot did not reach the connected client.",
      );
      expect(fakeApi.loadRequestBodies()).toHaveLength(2);
      expect(closeCodes).not.toContain(
        FOLIO_COLLAB_GENERATION_RETRY_CLOSE_CODE,
      );
      expect(provider.isAuthenticated).toBeTrue();
      const restored = new Doc();
      applyUpdate(
        restored,
        Buffer.from(fakeApi.latestSnapshotBase64() ?? "", "base64"),
      );
      expect(getTextContent(restored, "local")).toBe("local state");
      expect(getTextContent(restored, "replacement")).toBe(
        "concurrent saved state",
      );
      restored.destroy();
    } finally {
      fakeApi.releaseFirstStore();
      provider.destroy();
      document.destroy();
      replacement.destroy();
      await collabServer.destroy();
      await fakeApi.destroy();
    }
  });

  test.each([0, 1])(
    "closes only the reset generation after snapshot refusal (reset %i)",
    async (resetGeneration) => {
      const fakeApi = createFakeStellaApi({ holdFirstStore: true });
      const collabServer = await createCollabServer({
        apiUrl: fakeApi.url,
        debounceMs: 20,
        maxDebounceMs: 100,
        port: 0,
        serviceToken: TEST_SERVICE_TOKEN,
        shutdownDrainTimeoutMs: 25,
      });
      const document = new Doc();
      const closeCodes: number[] = [];
      const provider = createProvider({
        name: TEST_ROOM_NAME,
        onClose: (code) => {
          closeCodes.push(code);
        },
        token: "collab_token_test",
        url: collabServer.websocketUrl,
        ydoc: document,
      });

      try {
        await waitFor(
          () =>
            provider.isAuthenticated &&
            provider.synced &&
            fakeApi.loadRequestBodies().length === 1,
          "Provider did not load the room.",
        );
        const serverDocument =
          collabServer.hocuspocus.documents.get(TEST_ROOM_NAME);
        if (serverDocument === undefined) {
          throw new Error("Loaded room document is missing.");
        }
        const serverConnection = serverDocument.getConnections().at(0);
        if (serverConnection === undefined) {
          throw new Error("Loaded room connection is missing.");
        }
        await waitFor(
          () => serverDocument.store.clients.has(CANONICAL_YJS_AUTHORITY),
          "The room authority did not seed the room.",
        );
        // The seed's own store, which the server skips, runs before the edit.
        const storeId = `onStoreDocument-${TEST_ROOM_NAME}`;
        const { debouncer } = collabServer.hocuspocus;
        collabServer.hocuspocus.flushPendingStores();
        await waitFor(
          () =>
            !debouncer.isDebounced(storeId) &&
            !debouncer.isCurrentlyExecuting(storeId),
          "The seed's store did not settle.",
        );
        // A room only its authority wrote has nothing to store. This edit
        // schedules no store, so the one under test is the only one.
        const editor = new Doc();
        editor.getText("body").insert(0, "edit");
        applyUpdate(serverDocument, encodeStateAsUpdate(editor), {
          source: "local",
          skipStoreHooks: true,
        });
        editor.destroy();
        const storeResult = rejectionOf(
          collabServer.hocuspocus.hooks("onStoreDocument", {
            clientsCount: 1,
            document: serverDocument,
            documentName: TEST_ROOM_NAME,
            instance: collabServer.hocuspocus,
            lastContext: serverConnection.context,
            lastTransactionOrigin: undefined,
          }),
        );
        await waitFor(
          () => fakeApi.storeRequests() === 1,
          "First snapshot store did not start.",
        );
        fakeApi.setLoadResponse({
          generation: resetGeneration + 1,
          loadOutcome: "rematerialize-from-docx",
          resetGeneration,
          snapshotBase64: null,
          snapshotRevision: 1,
        });
        fakeApi.releaseFirstStore();
        const storeError = await storeResult;
        // The refusal retires the room, so the store is not retried.
        expect(storeError).toHaveProperty(
          "_tag",
          "CollabSnapshotRoomRetiredError",
        );
        expect(storeError).toHaveProperty(
          "cause",
          expect.any(FetchBoundaryError),
        );
        expect(storeError).toHaveProperty("cause.status", 428);
        expect(fakeApi.loadRequestBodies()).toHaveLength(2);
        if (resetGeneration === 0) {
          await waitFor(
            () => closeCodes.includes(FOLIO_COLLAB_GENERATION_RETRY_CLOSE_CODE),
            "Reset generation connection was not closed.",
          );
        } else {
          expect(closeCodes).not.toContain(
            FOLIO_COLLAB_GENERATION_RETRY_CLOSE_CODE,
          );
          expect(provider.isAuthenticated).toBeTrue();
        }
        expect(fakeApi.latestSnapshotBase64()).toBeNull();
        expect(fakeApi.latestSnapshotRevision()).toBe(1);
        expect(fakeApi.storeRequestBodies()).toHaveLength(1);
      } finally {
        fakeApi.releaseFirstStore();
        provider.destroy();
        document.destroy();
        await collabServer.destroy();
        await fakeApi.destroy();
      }
    },
  );

  test("rejects a stale snapshot generation without publishing old room state", async () => {
    const fakeApi = createFakeStellaApi({
      additionalRoomIds: [SECOND_TEST_ROOM_ID],
    });
    const collabServer = await createCollabServer({
      apiUrl: fakeApi.url,
      debounceMs: 20,
      maxDebounceMs: 100,
      port: 0,
      serviceToken: TEST_SERVICE_TOKEN,
      shutdownDrainTimeoutMs: 25,
    });
    const ydoc = new Doc();
    const closeCodes: number[] = [];
    const secondRoomCloseCodes: number[] = [];
    const provider = createProvider({
      name: TEST_ROOM_NAME,
      onClose: (code) => {
        closeCodes.push(code);
      },
      token: "collab_token_test",
      url: collabServer.websocketUrl,
      ydoc,
    });
    const secondRoomDoc = new Doc();
    const secondRoomProvider = createProvider({
      name: SECOND_TEST_ROOM_NAME,
      onClose: (code) => {
        secondRoomCloseCodes.push(code);
      },
      token: "collab_token_test",
      url: collabServer.websocketUrl,
      ydoc: secondRoomDoc,
    });

    try {
      await waitFor(
        () =>
          provider.isAuthenticated &&
          secondRoomProvider.isAuthenticated &&
          fakeApi.loadRequestBodies().length >= 2,
        "Providers did not load their initial room generations.",
      );
      fakeApi.setGeneration(1);

      ydoc.getText("body").insert(0, "must remain local");

      await waitFor(
        () => fakeApi.storeRequestBodies().length > 0,
        "Server did not reject the stale room generation.",
      );
      await waitFor(
        () => closeCodes.includes(FOLIO_COLLAB_GENERATION_RETRY_CLOSE_CODE),
        "Provider did not close after its room generation changed.",
      );
      expect(closeCodes).toContain(FOLIO_COLLAB_GENERATION_RETRY_CLOSE_CODE);
      expect(closeCodes).not.toContain(FOLIO_COLLAB_REDIS_RETRY_CLOSE_CODE);
      expect(secondRoomCloseCodes).not.toContain(
        FOLIO_COLLAB_GENERATION_RETRY_CLOSE_CODE,
      );
      expect(secondRoomProvider.isAuthenticated).toBeTrue();
      provider.destroy();
      await Bun.sleep(100);
      expect(fakeApi.storeRequests()).toBe(0);
      expect(fakeApi.latestSnapshotBase64()).toBeNull();
      for (const body of fakeApi.storeRequestBodies()) {
        expect(body).toMatchObject({
          expectedGeneration: 0,
          roomId: TEST_ROOM_ID,
        });
      }
      expect(
        fakeApi
          .loadRequestBodies()
          .filter((body) => body["roomId"] === TEST_ROOM_ID),
      ).toHaveLength(1);
    } finally {
      provider.destroy();
      secondRoomProvider.destroy();
      ydoc.destroy();
      secondRoomDoc.destroy();
      await collabServer.destroy();
      await fakeApi.destroy();
    }
  });

  test("bounds shutdown when a document cannot unload", async () => {
    const fakeApi = createFakeStellaApi();
    const collabServer = await createCollabServer({
      apiUrl: fakeApi.url,
      port: 0,
      serviceToken: TEST_SERVICE_TOKEN,
      shutdownDrainTimeoutMs: 25,
    });
    const ydoc = new Doc();
    const provider = createProvider({
      name: TEST_ROOM_NAME,
      token: "collab_token_test",
      url: collabServer.websocketUrl,
      ydoc,
    });
    let destroyed = false;

    try {
      await waitFor(
        () =>
          provider.isAuthenticated &&
          fakeApi.loadRequestBodies().length === 1 &&
          collabServer.hocuspocus.getDocumentsCount() === 1,
        "Provider did not load a document before shutdown.",
      );
      const neverUnload = new Promise<void>(() => {
        // This test models a buggy extension that never completes its hook.
      });
      collabServer.hocuspocus.configuration.extensions.push({
        beforeUnloadDocument: async () => {
          await neverUnload;
        },
      });

      await collabServer.destroy();
      destroyed = true;
    } finally {
      provider.destroy();
      ydoc.destroy();
      if (!destroyed) {
        await collabServer.destroy();
      }
      await fakeApi.destroy();
    }
  });

  test("a failed room load releases its heartbeat and token refresh", async () => {
    // The join refreshes its near-expiry token once; each refreshed token
    // expires again soon, so an armed refresh timer keeps firing.
    const fakeApi = createFakeStellaApi({
      loadFailureStatus: 500,
      refreshedTokenTtlMs: 600,
      tokenExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const collabServer = await createCollabServer({
      apiUrl: fakeApi.url,
      port: 0,
      roomHeartbeatIntervalMs: 20,
      serviceToken: TEST_SERVICE_TOKEN,
    });
    const ydoc = new Doc();
    let authenticationFailed = false;
    const provider = new HocuspocusProvider({
      document: ydoc,
      name: TEST_ROOM_NAME,
      onAuthenticationFailed: () => {
        authenticationFailed = true;
      },
      token: "collab_token_test",
      url: collabServer.websocketUrl,
    });

    try {
      await waitFor(
        () => authenticationFailed,
        "Provider was not refused after the room load failed.",
      );
      provider.destroy();
      expect(fakeApi.loadRequestBodies()).toHaveLength(1);
      expect(collabServer.hocuspocus.getDocumentsCount()).toBe(0);
      const heartbeatsAfterRefusal = fakeApi.heartbeatRequestBodies().length;
      const refreshesAfterRefusal = fakeApi.refreshRequests();
      // The join itself renewed both, so the fixture reaches the timers.
      expect(heartbeatsAfterRefusal).toBeGreaterThan(0);
      expect(refreshesAfterRefusal).toBeGreaterThan(0);

      // 45 heartbeat intervals and three refresh delays.
      await Bun.sleep(900);

      expect(fakeApi.heartbeatRequestBodies()).toHaveLength(
        heartbeatsAfterRefusal,
      );
      expect(fakeApi.refreshRequests()).toBe(refreshesAfterRefusal);
    } finally {
      provider.destroy();
      ydoc.destroy();
      await collabServer.destroy();
      await fakeApi.destroy();
    }
  });

  test.each([
    { reason: "an unavailable API", status: 503 },
    { reason: "a snapshot above the API size limit", status: 413 },
  ])(
    "retries a snapshot store refused by $reason until it lands after the last client leaves",
    async ({ status }) => {
      const fakeApi = createFakeStellaApi();
      const collabServer = await createCollabServer({
        apiUrl: fakeApi.url,
        debounceMs: 20,
        maxDebounceMs: 100,
        port: 0,
        serviceToken: TEST_SERVICE_TOKEN,
        snapshotStoreRetryBaseDelayMs: 10,
        snapshotStoreRetryMaxDelayMs: 40,
      });
      const ydoc = new Doc();
      const provider = createProvider({
        name: TEST_ROOM_NAME,
        token: "collab_token_test",
        url: collabServer.websocketUrl,
        ydoc,
      });

      try {
        await waitFor(
          () =>
            provider.isAuthenticated &&
            collabServer.hocuspocus.getDocumentsCount() === 1,
          "Provider did not load the room.",
        );
        fakeApi.setStoreFailureStatus(status);
        ydoc.getText("body").insert(0, "kept until stored");

        await waitFor(
          () => fakeApi.storeRequestBodies().length >= 2,
          "Server did not retry the refused snapshot store.",
        );
        provider.destroy();
        const attemptsAtLastDisconnect = fakeApi.storeRequestBodies().length;
        await waitFor(
          () =>
            fakeApi.storeRequestBodies().length >= attemptsAtLastDisconnect + 2,
          "Server stopped retrying once the last client left.",
        );
        expect(collabServer.hocuspocus.getDocumentsCount()).toBe(1);
        expect(fakeApi.latestSnapshotRevision()).toBe(0);

        fakeApi.setStoreFailureStatus(null);

        await waitFor(
          () =>
            fakeApi.latestSnapshotRevision() === 1 &&
            collabServer.hocuspocus.getDocumentsCount() === 0,
          "Server did not store and release the room once the API accepted it.",
        );
        const restored = new Doc();
        applyUpdate(
          restored,
          Buffer.from(fakeApi.latestSnapshotBase64() ?? "", "base64"),
        );
        expect(getTextContent(restored, "body")).toBe("kept until stored");
        restored.destroy();
      } finally {
        provider.destroy();
        ydoc.destroy();
        await collabServer.destroy();
        await fakeApi.destroy();
      }
    },
  );

  test("retires a snapshot store whose retry finds a newer room generation without an unhandled rejection", async () => {
    const fakeApi = createFakeStellaApi();
    const collabServer = await createCollabServer({
      apiUrl: fakeApi.url,
      debounceMs: 20,
      maxDebounceMs: 100,
      port: 0,
      serviceToken: TEST_SERVICE_TOKEN,
      snapshotStoreRetryBaseDelayMs: 50,
      snapshotStoreRetryMaxDelayMs: 50,
    });
    const ydoc = new Doc();
    const provider = createProvider({
      name: TEST_ROOM_NAME,
      token: "collab_token_test",
      url: collabServer.websocketUrl,
      ydoc,
    });
    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on("unhandledRejection", onUnhandledRejection);

    try {
      await waitFor(
        () =>
          provider.isAuthenticated &&
          collabServer.hocuspocus.getDocumentsCount() === 1,
        "Provider did not load the room.",
      );
      fakeApi.setStoreFailureStatus(503);
      ydoc.getText("body").insert(0, "retired state");

      await waitFor(
        () => fakeApi.storeRequestBodies().length === 1,
        "Initial snapshot store did not fail.",
      );
      collabServer.hocuspocus.storeDocumentHooks = async (
        _document,
        payload,
      ) => {
        await collabServer.hocuspocus.hooks("onStoreDocument", payload);
      };
      fakeApi.setStoreFailureStatus(null);
      fakeApi.setGeneration(1);

      await waitFor(
        () => fakeApi.storeRequestBodies().length === 2,
        "Snapshot store retry did not reach the newer generation.",
      );
      await Bun.sleep(100);

      expect(unhandledRejections).toEqual([]);
      expect(fakeApi.latestSnapshotRevision()).toBe(0);
      expect(fakeApi.storeRequestBodies()).toHaveLength(2);
    } finally {
      process.off("unhandledRejection", onUnhandledRejection);
      provider.destroy();
      ydoc.destroy();
      await collabServer.destroy();
      await fakeApi.destroy();
    }
  });

  test("stores a room whose last-disconnect store failed when the server shuts down", async () => {
    const fakeApi = createFakeStellaApi();
    const collabServer = await createCollabServer({
      apiUrl: fakeApi.url,
      debounceMs: 10_000,
      maxDebounceMs: 10_000,
      port: 0,
      serviceToken: TEST_SERVICE_TOKEN,
      shutdownDrainTimeoutMs: 2000,
      snapshotStoreRetryBaseDelayMs: 60_000,
    });
    const ydoc = new Doc();
    const provider = createProvider({
      name: TEST_ROOM_NAME,
      token: "collab_token_test",
      url: collabServer.websocketUrl,
      ydoc,
    });
    let destroyed = false;

    try {
      await waitFor(
        () =>
          provider.isAuthenticated &&
          collabServer.hocuspocus.getDocumentsCount() === 1,
        "Provider did not load the room.",
      );
      fakeApi.setStoreFailureStatus(503);
      ydoc.getText("body").insert(0, "stored at shutdown");
      provider.flushPendingUpdates();
      await waitFor(
        () =>
          collabServer.hocuspocus.documents
            .get(TEST_ROOM_NAME)
            ?.getText("body")
            .toJSON() === "stored at shutdown",
        "Server did not receive the edit.",
      );
      provider.destroy();
      await waitFor(
        () => fakeApi.storeRequestBodies().length === 1,
        "Server did not attempt the last-disconnect store.",
      );
      expect(fakeApi.latestSnapshotRevision()).toBe(0);

      fakeApi.setStoreFailureStatus(null);
      await collabServer.destroy();
      destroyed = true;

      expect(fakeApi.storeRequestBodies()).toHaveLength(2);
      expect(fakeApi.latestSnapshotRevision()).toBe(1);
      const restored = new Doc();
      applyUpdate(
        restored,
        Buffer.from(fakeApi.latestSnapshotBase64() ?? "", "base64"),
      );
      expect(getTextContent(restored, "body")).toBe("stored at shutdown");
      restored.destroy();
    } finally {
      provider.destroy();
      ydoc.destroy();
      if (!destroyed) {
        await collabServer.destroy();
      }
      await fakeApi.destroy();
    }
  });

  test("refreshes the stella API token before storing snapshots", async () => {
    const initialToken = "collab_token_initial";
    const refreshedToken = "collab_token_refreshed";
    const fakeApi = createFakeStellaApi({
      refreshedToken,
      token: initialToken,
      tokenExpiresAt: new Date(Date.now() + 50).toISOString(),
    });
    const collabServer = await createCollabServer({
      apiUrl: fakeApi.url,
      debounceMs: 20,
      maxDebounceMs: 100,
      port: 0,
      serviceToken: TEST_SERVICE_TOKEN,
    });

    const ydoc = new Doc();
    const provider = createProvider({
      name: TEST_ROOM_NAME,
      token: initialToken,
      url: collabServer.websocketUrl,
      ydoc,
    });

    try {
      await waitFor(
        () => provider.isAuthenticated,
        "Provider did not authenticate.",
      );
      await waitFor(
        () => fakeApi.refreshRequests() > 0,
        "Server did not refresh the token before expiry.",
      );

      ydoc.getText("body").insert(0, "stored with refreshed token");

      await waitFor(
        () => fakeApi.storeRequests() > 0,
        "Server did not persist a snapshot after refreshing.",
      );

      expect(fakeApi.storeRequestBodies()[0]).toMatchObject({
        expectedGeneration: 0,
        roomId: TEST_ROOM_ID,
      });
      expect(fakeApi.snapshotAuthorizationHeaders()).toContain(
        `Bearer ${TEST_SERVICE_TOKEN}`,
      );
    } finally {
      provider.destroy();
      ydoc.destroy();
      await collabServer.destroy();
      await fakeApi.destroy();
    }
  });

  test("replaces a cached room token when a new token has the same expiry", async () => {
    const initialToken = "collab_token_initial";
    const replacementToken = "collab_token_replacement";
    const fakeApi = createFakeStellaApi({
      replacementToken,
      token: initialToken,
      tokenExpiresAt: farFutureTokenExpiresAt(),
    });
    const collabServer = await createCollabServer({
      apiUrl: fakeApi.url,
      debounceMs: 20,
      maxDebounceMs: 100,
      port: 0,
      serviceToken: TEST_SERVICE_TOKEN,
    });

    const firstDoc = new Doc();
    const secondDoc = new Doc();
    const firstProvider = createProvider({
      name: TEST_ROOM_NAME,
      token: initialToken,
      url: collabServer.websocketUrl,
      ydoc: firstDoc,
    });

    try {
      await waitFor(
        () => firstProvider.isAuthenticated,
        "First provider did not authenticate.",
      );

      const secondProvider = createProvider({
        name: TEST_ROOM_NAME,
        token: replacementToken,
        url: collabServer.websocketUrl,
        ydoc: secondDoc,
      });

      try {
        await waitFor(
          () => secondProvider.isAuthenticated,
          "Second provider did not authenticate.",
        );

        secondDoc.getText("body").insert(0, "stored with replacement token");

        await waitFor(
          () => fakeApi.storeRequests() > 0,
          "Server did not persist a snapshot with the replacement token.",
        );

        expect(fakeApi.snapshotAuthorizationHeaders()).toContain(
          `Bearer ${TEST_SERVICE_TOKEN}`,
        );
      } finally {
        secondProvider.destroy();
      }
    } finally {
      firstProvider.destroy();
      firstDoc.destroy();
      secondDoc.destroy();
      await collabServer.destroy();
      await fakeApi.destroy();
    }
  });

  test("does not persist snapshots for read-only sessions", async () => {
    const fakeApi = createFakeStellaApi({ canEdit: false });
    const collabServer = await createCollabServer({
      apiUrl: fakeApi.url,
      debounceMs: 20,
      maxDebounceMs: 100,
      port: 0,
      serviceToken: TEST_SERVICE_TOKEN,
    });

    const ydoc = new Doc();
    const provider = createProvider({
      name: TEST_ROOM_NAME,
      token: "collab_token_test",
      url: collabServer.websocketUrl,
      ydoc,
    });

    try {
      await waitFor(
        () => provider.isAuthenticated,
        "Provider did not authenticate.",
      );

      ydoc.getText("body").insert(0, "read-only local edit");
      // real-time: absence of persistence must outlast the configured debounce window.
      await Bun.sleep(150);

      expect(fakeApi.storeRequests()).toBe(0);
    } finally {
      provider.destroy();
      ydoc.destroy();
      await collabServer.destroy();
      await fakeApi.destroy();
    }
  });

  test("keeps other participants' heartbeats when one join fails", async () => {
    const fakeApi = createFakeStellaApi({
      heartbeatRefusedToken: "collab_token_refused",
    });
    const collabServer = await createCollabServer({
      apiUrl: fakeApi.url,
      debounceMs: 10_000,
      maxDebounceMs: 10_000,
      port: 0,
      roomActivityHeartbeatIntervalMs: 20,
      serviceToken: TEST_SERVICE_TOKEN,
    });
    const writerDocument = new Doc();
    const refusedDocument = new Doc();
    let refusedJoinFailed = false;
    const writer = createProvider({
      name: TEST_ROOM_NAME,
      token: "collab_token_test",
      url: collabServer.websocketUrl,
      ydoc: writerDocument,
    });
    let refused: HocuspocusProvider | undefined;
    const writerHeartbeats = () =>
      fakeApi
        .heartbeatRequestBodies()
        .filter((body) => body["token"] === "collab_token_test").length;

    try {
      await waitFor(
        () => writer.isAuthenticated,
        "Writer did not authenticate.",
      );
      refused = new HocuspocusProvider({
        document: refusedDocument,
        name: TEST_ROOM_NAME,
        onAuthenticationFailed: () => {
          refusedJoinFailed = true;
        },
        token: "collab_token_refused",
        url: collabServer.websocketUrl,
      });
      await waitFor(
        () => refusedJoinFailed,
        "The refused join was not rejected.",
      );

      const heartbeatsAfterFailedJoin = writerHeartbeats();
      await waitFor(
        () => writerHeartbeats() > heartbeatsAfterFailedJoin + 4,
        "The writer's heartbeats stopped after another join failed.",
      );
      expect(writer.isAuthenticated).toBe(true);
    } finally {
      refused?.destroy();
      writer.destroy();
      refusedDocument.destroy();
      writerDocument.destroy();
      await collabServer.destroy();
      await fakeApi.destroy();
    }
  });

  test("rejects clients when stella API authorization fails", async () => {
    const fakeApi = createFakeStellaApi();
    const collabServer = await createCollabServer({
      apiUrl: fakeApi.url,
      debounceMs: 20,
      maxDebounceMs: 100,
      port: 0,
      serviceToken: TEST_SERVICE_TOKEN,
    });
    const ydoc = new Doc();
    let authenticationFailed = false;
    let provider: HocuspocusProvider | undefined;

    try {
      provider = new HocuspocusProvider({
        document: ydoc,
        name: TEST_ROOM_NAME,
        onAuthenticationFailed: () => {
          authenticationFailed = true;
        },
        token: "wrong_token",
        url: collabServer.websocketUrl,
      });

      await waitFor(
        () => authenticationFailed,
        "Provider was not rejected after failed authorization.",
      );

      expect(provider.isAuthenticated).toBe(false);
    } finally {
      provider?.destroy();
      ydoc.destroy();
      await collabServer.destroy();
      await fakeApi.destroy();
    }
  });

  test("does not forward room tokens through API redirects", async () => {
    let redirectedRequests = 0;
    const redirectTarget = Bun.serve({
      fetch: () => {
        redirectedRequests += 1;
        return Response.json({ message: "Redirect target reached." });
      },
      port: 0,
    });
    const redirectTargetPort = redirectTarget.port;
    if (redirectTargetPort === undefined) {
      throw new Error("Redirect target did not expose a listening port.");
    }

    const redirectingApi = Bun.serve({
      fetch: () =>
        Response.redirect(
          `http://127.0.0.1:${String(redirectTargetPort)}/token-target`,
          307,
        ),
      port: 0,
    });
    const redirectingApiPort = redirectingApi.port;
    if (redirectingApiPort === undefined) {
      throw new Error("Redirecting API did not expose a listening port.");
    }

    const collabServer = await createCollabServer({
      apiUrl: `http://127.0.0.1:${String(redirectingApiPort)}`,
      port: 0,
      serviceToken: TEST_SERVICE_TOKEN,
    });
    const ydoc = new Doc();
    let authenticationFailed = false;
    const provider = new HocuspocusProvider({
      document: ydoc,
      name: TEST_ROOM_NAME,
      onAuthenticationFailed: () => {
        authenticationFailed = true;
      },
      token: "collab_token_redirect_test",
      url: collabServer.websocketUrl,
    });

    try {
      await waitFor(
        () => authenticationFailed,
        "Provider was not rejected after the API redirect.",
      );
      expect(redirectedRequests).toBe(0);
    } finally {
      provider.destroy();
      ydoc.destroy();
      await collabServer.destroy();
      await redirectingApi.stop(true);
      await redirectTarget.stop(true);
    }
  });
});

describe.skipIf(redisTestUrl === undefined)(
  "Redis-backed collaboration server",
  () => {
    test("converges document and awareness updates across two replicas", async () => {
      const redisUrl = requireRedisTestUrl();
      const fakeApi = createFakeStellaApi();
      const { first: firstServer, second: secondServer } =
        await spawnRedisBackedCollabProcesses({
          apiUrl: fakeApi.url,
          redisUrl,
        });
      const firstDoc = new Doc();
      const secondDoc = new Doc();
      const lateDoc = new Doc();
      const firstCloseCodes: number[] = [];
      const secondCloseCodes: number[] = [];
      const firstProvider = createProvider({
        name: TEST_ROOM_NAME,
        onClose: (code) => {
          firstCloseCodes.push(code);
        },
        token: "collab_token_test",
        url: firstServer.websocketUrl,
        ydoc: firstDoc,
      });
      const secondProvider = createProvider({
        name: TEST_ROOM_NAME,
        onClose: (code) => {
          secondCloseCodes.push(code);
        },
        token: "collab_token_test",
        url: secondServer.websocketUrl,
        ydoc: secondDoc,
      });
      let lateProvider: HocuspocusProvider | undefined;
      let redisWasStopped = false;

      try {
        await waitFor(
          async () =>
            (await readinessStatus(firstServer)) === 200 &&
            (await readinessStatus(secondServer)) === 200,
          "Redis clients did not become ready.",
          10_000,
        );
        expect(firstServer.redisExtensionFirst).toBe(true);
        expect(secondServer.redisExtensionFirst).toBe(true);
        await waitFor(
          () => firstProvider.isAuthenticated && secondProvider.isAuthenticated,
          "Providers did not authenticate across replicas.",
          10_000,
        );
        await waitFor(
          () => firstProvider.isSynced && secondProvider.isSynced,
          "Providers did not finish their initial cross-replica sync.",
          10_000,
        );

        firstProvider.awareness?.setLocalStateField("user", {
          color: "#000000",
          name: "First user",
        });
        await waitFor(
          () =>
            Array.from(
              secondProvider.awareness?.getStates().values() ?? [],
            ).some((state) => hasAwarenessUserName(state, "Authorized user")),
          "Awareness did not cross the Redis boundary.",
        );

        const storesBeforeUpdate = fakeApi.storeRequests();
        firstDoc.getText("body").insert(0, "shared");
        await waitFor(
          () => getTextContent(secondDoc, "body") === "shared",
          "Document update did not cross the Redis boundary.",
        );
        await waitFor(
          () => fakeApi.storeRequests() > storesBeforeUpdate,
          "Redis-backed room was not persisted.",
        );
        // real-time: observe that the other replica does not duplicate the debounced store.
        await Bun.sleep(150);
        expect(fakeApi.storeRequests() - storesBeforeUpdate).toBe(1);

        firstDoc.getText("body").insert(0, "A");
        secondDoc.getText("body").insert(0, "B");
        await waitFor(
          () =>
            getTextContent(firstDoc, "body") ===
              getTextContent(secondDoc, "body") &&
            getTextContent(firstDoc, "body").length === 8,
          "Concurrent cross-replica updates did not converge.",
        );

        lateProvider = createProvider({
          name: TEST_ROOM_NAME,
          token: "collab_token_test",
          url: secondServer.websocketUrl,
          ydoc: lateDoc,
        });
        await waitFor(
          () =>
            lateProvider?.isAuthenticated === true &&
            getTextContent(lateDoc, "body") ===
              getTextContent(firstDoc, "body"),
          "Late joiner did not receive the converged room.",
          10_000,
        );

        if (redisContainerId === undefined) {
          return;
        }

        redisWasStopped = true;
        const redisUnavailable = waitFor(
          async () =>
            (await readinessStatus(firstServer)) === 503 &&
            (await readinessStatus(secondServer)) === 503,
          "Replicas remained ready after Redis stopped.",
          10_000,
        );
        await runDocker({
          action: "kill",
          containerId: redisContainerId,
          observed: redisUnavailable,
        });
        await redisUnavailable;
        expect((await fetch(`${firstServer.httpUrl}/readyz`)).status).toBe(503);
        expect((await fetch(`${secondServer.httpUrl}/readyz`)).status).toBe(
          503,
        );
        await waitFor(
          () =>
            firstCloseCodes.includes(FOLIO_COLLAB_REDIS_RETRY_CLOSE_CODE) &&
            secondCloseCodes.includes(FOLIO_COLLAB_REDIS_RETRY_CLOSE_CODE),
          "Replicas did not close clients with the retryable code.",
          10_000,
        );

        firstDoc.getText("body").insert(0, "offline-first-");
        secondDoc.getText("body").insert(0, "offline-second-");

        await runDocker({ action: "start", containerId: redisContainerId });
        redisWasStopped = false;
        await waitFor(
          async () =>
            (await readinessStatus(firstServer)) === 200 &&
            (await readinessStatus(secondServer)) === 200,
          "Replicas did not become ready after Redis restarted.",
          20_000,
        );
        await waitFor(
          () =>
            firstProvider.isAuthenticated &&
            secondProvider.isAuthenticated &&
            getTextContent(firstDoc, "body") ===
              getTextContent(secondDoc, "body"),
          "Providers did not reconnect with their local Yjs updates.",
          20_000,
        );
      } finally {
        if (redisWasStopped && redisContainerId !== undefined) {
          await runDocker({ action: "start", containerId: redisContainerId });
        }
        lateProvider?.destroy();
        firstProvider.destroy();
        secondProvider.destroy();
        lateDoc.destroy();
        firstDoc.destroy();
        secondDoc.destroy();
        await firstServer.destroy();
        await secondServer.destroy();
        await fakeApi.destroy();
      }
    }, 120_000);
  },
);
