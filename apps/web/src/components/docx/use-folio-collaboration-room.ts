import { useRef, useState } from "react";
import type { RefObject } from "react";

import type { HocuspocusProvider } from "@hocuspocus/provider";
import type * as HocuspocusProviderModule from "@hocuspocus/provider";
import { panic, Result, TaggedError } from "better-result";
import { useTranslations } from "use-intl";
import * as v from "valibot";
import type * as Yjs from "yjs";

import {
  FOLIO_COLLAB_FLUSH_REQUEST_TYPE,
  FOLIO_COLLAB_GENERATION_RETRY_CLOSE_CODE,
  FOLIO_COLLAB_SEED_PREPARING_CODE,
  folioCollabFlushResponseSchema,
  folioCollabSnapshotCounterSchema,
} from "@stll/api-contract/folio-collab";
import { sleep } from "@stll/concurrency/sleep";
import { FetchBoundaryError } from "@stll/errors";
import { fetchWithTimeout } from "@stll/fetch";
import { canonicalSnapshotId } from "@stll/folio-core/canonical/canonicalRoomBase";
import type { CanonicalRoomCollaboration } from "@stll/folio-core/controller/canonicalRoomEditor";
import {
  type CanonicalYjsConnection,
  type CanonicalYjsRoomError,
  openCanonicalYjsRoom,
} from "@stll/folio-core/controller/canonicalYjsRoom";
import { Temporal } from "@stll/time";
import {
  useExternalSyncEffect,
  useKeyedState,
  useLatestCallback,
} from "@stll/ui/effects";

import { createUnconfirmedEdits } from "@/components/docx/unconfirmed-edits";
import type { UnconfirmedEdits } from "@/components/docx/unconfirmed-edits";
import { env } from "@/env";
import { useUnsavedWork } from "@/hooks/use-unsaved-work";
import { getAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { detached } from "@/lib/detached";
import { APIError, unwrapApiResponse } from "@/lib/errors/api";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { createUuid } from "@/lib/uuid";

import {
  awaitsSeedReceipt,
  holdsUnsentText,
  isRoomOver,
  publicRoomState,
  ROOM_CONNECTING,
  ROOM_PREPARING,
  transitionRoomLifecycle,
} from "./folio-collaboration-lifecycle";
import type {
  FolioCollaborationRoomState,
  RoomLifecycle,
  RoomLifecycleEvent,
  RoomSocket,
} from "./folio-collaboration-lifecycle";
import { advanceFolioCollaborationMutationRevision } from "./folio-collaboration-mutations";
import { createRejoinBackoff } from "./folio-collaboration-rejoin-backoff";
import type { RejoinBackoff } from "./folio-collaboration-rejoin-backoff";
import { createSeedClaim } from "./folio-collaboration-seed-claim";
import {
  completeFolioSeedReceipt,
  FolioCollaborationSeedPreparingError,
  waitForFolioCollaborationSeed,
} from "./folio-collaboration-seed-receipt";

const ROOM_UNAVAILABLE: FolioCollaborationRoomState = {
  status: "unavailable",
  room: null,
  message: null,
};

type UseFolioCollaborationRoomOptions = {
  hasSessionChangesRef: RefObject<boolean>;
  enabled: boolean;
  entityId: string;
  propertyId: string;
  /** Collaborator identity for awareness; null keeps the local editor path. */
  user: {
    id: string;
    image: string | null;
    name: string;
  } | null;
  workspaceId: string;
};

const FOLIO_COLLAB_TOKEN_REFRESH_LEEWAY_MS = 5 * 60 * 1000;
const SEED_DOCUMENT_DOWNLOAD_TIMEOUT_MS = 10_000;
const COLLAB_FLUSH_TIMEOUT_MS = 10_000;
const COLLAB_API_TIMEOUT_MS = 10_000;
// Peers receive the server-derived color; the local cursor is never rendered.
const LOCAL_AWARENESS_PLACEHOLDER_COLOR = "#000000";
const flushResponseSchema = v.pipe(
  v.string(),
  v.parseJson(),
  folioCollabFlushResponseSchema,
);
const joinResponseSchema = v.object({
  generation: folioCollabSnapshotCounterSchema,
  roomId: v.string(),
  roomName: v.string(),
  seedDownloadUrl: v.string(),
  shouldSeed: v.boolean(),
  snapshotRecovery: v.picklist(["none", "unsaved-changes-discarded"]),
  token: v.string(),
  tokenExpiresAt: v.string(),
});
type JoinedFolioCollaborationRoom = v.InferOutput<typeof joinResponseSchema>;

const refreshResponseSchema = v.object({
  canEdit: v.boolean(),
  generation: folioCollabSnapshotCounterSchema,
  token: v.string(),
  tokenExpiresAt: v.string(),
});

const throwIfCollaborationSeedIsPreparing = (
  error: {
    status: number;
    value: unknown;
  } | null,
) => {
  if (error?.status !== 409) {
    return;
  }
  const preparing = v.safeParse(
    v.object({ code: v.literal(FOLIO_COLLAB_SEED_PREPARING_CODE) }),
    error.value,
  );
  if (preparing.success) {
    throw new FolioCollaborationSeedPreparingError({
      message: "Collaborative editing room is still preparing.",
    });
  }
};

const joinFolioCollaborationRoom = async ({
  entityId,
  propertyId,
  workspaceId,
  signal,
}: {
  entityId: string;
  propertyId: string;
  workspaceId: string;
  signal?: AbortSignal;
}) => {
  const entitiesRoute = api.entities({ workspaceId });
  const response = await invokeAppOnlyWrite(
    "folio-collaboration.join",
    async () => {
      const result = await entitiesRoute["folio-collab-rooms"].join.post(
        { entityId, propertyId },
        {
          fetch: {
            ...(signal === undefined ? {} : { signal }),
            timeoutMs: COLLAB_API_TIMEOUT_MS,
          },
        },
      );
      throwIfCollaborationSeedIsPreparing(result.error);
      return unwrapApiResponse(result);
    },
  );
  return response;
};

const refreshFolioCollaborationToken = async (body: {
  roomId: string;
  token: string;
}) => {
  const response = await invokeAppOnlyWrite(
    "folio-collaboration.refresh-token",
    async () => {
      const result = await api["folio-collab-rooms"]["refresh-token"].post(
        body,
        {
          fetch: { timeoutMs: COLLAB_API_TIMEOUT_MS },
        },
      );
      throwIfCollaborationSeedIsPreparing(result.error);
      return unwrapApiResponse(result);
    },
  );
  return response;
};

const acknowledgeFolioCollaborationSeed = async (body: {
  roomId: string;
  token: string;
  snapshotSha256Hex: string;
}) => {
  const response = await invokeAppOnlyWrite(
    "folio-collaboration.seed.acknowledge",
    async () => {
      const result = await api["folio-collab-rooms"].snapshot.seed.post(body, {
        fetch: { timeoutMs: COLLAB_API_TIMEOUT_MS },
      });
      throwIfCollaborationSeedIsPreparing(result.error);
      return unwrapApiResponse(result);
    },
  );
  return response;
};

class CollaborationFlushError extends TaggedError("CollaborationFlushError")<{
  message: string;
}> {}

class CollaborationGenerationRejoinError extends TaggedError(
  "CollaborationGenerationRejoinError",
)<{
  cause: unknown;
  message: string;
}> {}

type CollaborationRuntimeModules = {
  hocuspocus: typeof HocuspocusProviderModule;
  yjs: typeof Yjs;
};

let collaborationRuntimeModulesPromise: Promise<CollaborationRuntimeModules> | null =
  null;

const loadCollaborationRuntimeModules =
  async (): Promise<CollaborationRuntimeModules> => {
    collaborationRuntimeModulesPromise ??= Promise.all([
      import("@hocuspocus/provider"),
      import("yjs"),
    ])
      .then(([hocuspocus, yjs]) => ({
        hocuspocus,
        yjs,
      }))
      .catch((error: unknown) => {
        collaborationRuntimeModulesPromise = null;
        throw error;
      });

    return await collaborationRuntimeModulesPromise;
  };

// Seed downloads fail as FetchBoundaryError, typed API calls as APIError;
// rejoin and read-only recovery branch on the HTTP status of either.
const httpFailureStatus = (error: unknown): number | null =>
  error instanceof FetchBoundaryError || APIError.is(error)
    ? (error.status ?? null)
    : null;

const fetchSeedDocumentBuffer = async (
  seedDownloadUrl: string,
  signal: AbortSignal,
) => {
  const response = await fetchWithTimeout(seedDownloadUrl, {
    signal,
    timeoutMs: SEED_DOCUMENT_DOWNLOAD_TIMEOUT_MS,
  });
  if (!response.ok) {
    throw new FetchBoundaryError({
      url: seedDownloadUrl,
      status: response.status,
      statusText: response.statusText,
      message: "Failed to download collaborative editing seed file.",
    });
  }
  return await response.arrayBuffer();
};

/**
 * Whether the room's reader gave the journal up. It goes on after an entry, an
 * answer or a request that is refused, and stops on anything else.
 */
const isJournalUnreadable = ({ reason }: CanonicalYjsRoomError): boolean => {
  switch (reason) {
    case "foreignJournalEntry":
    case "invalidAnswer":
    case "submissionFailed":
      return false;
    case "authorityStopped":
    case "invalidInboxEntry":
    case "invalidJournalEntry":
    case "journalConflict":
    case "journalRewritten":
    case "legacyProseMirrorRoom":
    case "restoreFailed":
    case "snapshotMismatch":
      return true;
    default:
      reason satisfies never;
      return panic("Unhandled collaboration journal error");
  }
};

/** A room connection the provider's events switch on and off. */
const createRoomConnection = (): {
  connection: CanonicalYjsConnection;
  setConnected: (connected: boolean) => void;
} => {
  let connected = false;
  const listeners = new Set<(connected: boolean) => void>();
  return {
    connection: {
      get connected() {
        return connected;
      },
      onChange: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
    setConnected: (next) => {
      if (connected === next) {
        return;
      }
      connected = next;
      for (const listener of listeners) {
        listener(next);
      }
    },
  };
};

/** What a connection opens from when another one joined for it. */
type HandedJoin = {
  response: JoinedFolioCollaborationRoom;
  /** Null when the bytes are still to be downloaded. */
  seedDocumentBuffer: ArrayBuffer | null;
};

/** The document a connection is for, and who opens it. */
type RoomTarget = {
  entityId: string;
  propertyId: string;
  userId: string | null;
  workspaceId: string;
};

type UseFolioCollaborationRoomResult = {
  /** Whether the document may hold text only this editor has. */
  hasUnsentText: boolean;
  state: FolioCollaborationRoomState;
};

/**
 * The room the options ask for. While its document may hold unsent text the
 * room stays, whatever the options say by then: only the person leaves it.
 */
export const useFolioCollaborationRoom = ({
  hasSessionChangesRef,
  enabled,
  user,
  ...asked
}: UseFolioCollaborationRoomOptions): UseFolioCollaborationRoomResult => {
  const t = useTranslations();
  const getActionFailedMessage = useLatestCallback(() =>
    t("errors.actionFailed"),
  );
  const getEditOpenFailedMessage = useLatestCallback(() =>
    t("folio.editOpenFailed"),
  );
  const getEditPermissionDeniedMessage = useLatestCallback(() =>
    t("folio.editPermissionDenied"),
  );
  const getSnapshotRecoveryMessage = useLatestCallback(() =>
    t("folio.collaborationSnapshotRecovered"),
  );
  const getEditRefusedMessage = useLatestCallback(() =>
    t("folio.collaborationEditRefused"),
  );
  const [connectionAttempt, setConnectionAttempt] = useState(0);
  const pendingGenerationJoin = useRef<
    | (HandedJoin & {
        /** The new connection goes on with the rejoins that led to it. */
        rejoinBackoff: RejoinBackoff;
        targetKey: string;
      })
    | null
  >(null);
  const [held, setHeld] = useState<RoomTarget | null>(null);
  const { entityId, propertyId, userId, workspaceId } = held ?? {
    ...asked,
    userId: user?.id ?? null,
  };
  const targetKey = JSON.stringify([workspaceId, entityId, propertyId, userId]);
  const collabUrl = env.VITE_COLLAB_URL;
  const userImage = user?.image ?? null;
  const userName = user?.name ?? null;
  const getAwarenessUser = useLatestCallback(() => {
    if (userId === null || userName === null) {
      return null;
    }
    return {
      color: LOCAL_AWARENESS_PLACEHOLDER_COLOR,
      id: userId,
      image: userImage,
      name: userName,
    };
  });
  const canConnect =
    collabUrl !== undefined &&
    (held !== null || (enabled && userId !== null && userName !== null));
  // One connection per target, URL and attempt: its state starts over as
  // connecting whenever the effect below opens a new one, and a room that
  // cannot connect is unavailable without holding any state.
  const connectionKey = JSON.stringify([
    targetKey,
    collabUrl,
    connectionAttempt,
    canConnect,
  ]);
  const [connectionState, setState] =
    useKeyedState<FolioCollaborationRoomState>(connectionKey, ROOM_CONNECTING);
  const state = canConnect ? connectionState : ROOM_UNAVAILABLE;
  const unconfirmedEditsRef = useRef<UnconfirmedEdits | null>(null);
  const [unsequenced, setUnsequenced] = useKeyedState(connectionKey, false);
  useUnsavedWork({
    surface: "docx-edit-session",
    guard: "unload",
    isDirty: unsequenced || held !== null,
    isDirtyNow: () => unconfirmedEditsRef.current?.isAny() === true,
    onSessionChange: {
      type: "save",
      save: async () => {
        const edits = unconfirmedEditsRef.current;
        if (edits?.isAbandoned() === true) {
          return false;
        }
        await edits?.confirmed();
        return true;
      },
    },
  });

  useExternalSyncEffect(() => {
    // A join is for the connection that comes right after it, or for none.
    const pendingJoin = pendingGenerationJoin.current;
    pendingGenerationJoin.current = null;
    if (!canConnect) {
      return undefined;
    }

    const cachedJoin =
      pendingJoin?.targetKey === targetKey ? pendingJoin : null;
    const rejoinBackoff =
      cachedJoin?.rejoinBackoff ??
      createRejoinBackoff({
        now: () => Temporal.Now.instant().epochMilliseconds,
      });
    let lifecycle: RoomLifecycle = ROOM_PREPARING;
    let provider: HocuspocusProvider | null = null;
    let collaborationDocument: Yjs.Doc | null = null;
    const generationRejoinAbortController = new AbortController();
    const currentVersionAbortController = new AbortController();
    // The seed of the current version, handed out while the document is kept.
    const seedClaim = createSeedClaim<JoinedFolioCollaborationRoom>({
      now: () => Temporal.Now.instant().epochMilliseconds,
    });
    const seedReceiptAbortController = new AbortController();
    const pendingFlushes = new Map<
      string,
      {
        reject: (error: CollaborationFlushError) => void;
        resolve: (snapshotRevision: number) => void;
        timer: ReturnType<typeof setTimeout>;
      }
    >();
    const isOver = () => isRoomOver(lifecycle);
    const send = (event: RoomLifecycleEvent) => {
      const previous = lifecycle;
      const next = transitionRoomLifecycle(previous, event);
      if (next === previous) {
        return next;
      }
      lifecycle = next;
      // A refused seed receipt asks for another join, synced or not.
      if (
        next.phase === "synced" &&
        next.session.seedReceipt === "acknowledged"
      ) {
        rejoinBackoff.reset();
      }
      const shown = publicRoomState(next);
      if (shown !== null) {
        setState(shown);
      }
      setHeld((current) =>
        holdsUnsentText(next)
          ? (current ?? { entityId, propertyId, userId, workspaceId })
          : null,
      );
      if (isRoomOver(next) && holdsUnsentText(next)) {
        unconfirmedEditsRef.current?.abandon();
      }
      // A finished rejoin is the one way to leave that phase alive.
      if (
        provider !== null &&
        previous.phase === "rejoining" &&
        next.phase !== "rejoining" &&
        !isRoomOver(next)
      ) {
        detached(
          provider.connect(),
          "use-folio-collaboration-room.generation-reconnect",
        );
      }
      return next;
    };
    /** Ends the connection for good, with whatever it still had under way. */
    const endConnection = (
      reason: Extract<
        RoomLifecycleEvent,
        { type: "failed" | "journalUnreadable" }
      >,
    ) => {
      send(reason);
      generationRejoinAbortController.abort();
      seedReceiptAbortController.abort();
      provider?.disconnect();
    };
    const failRoom = (message: string) => {
      endConnection({ type: "failed", message });
    };

    const joinRoom = async (signal: AbortSignal) =>
      v.parse(
        joinResponseSchema,
        await joinFolioCollaborationRoom({
          entityId,
          propertyId,
          signal,
          workspaceId,
        }),
      );

    /** Has another connection take over, with the join it opens from. */
    const startOver = ({ response, seedDocumentBuffer }: HandedJoin) => {
      pendingGenerationJoin.current = {
        rejoinBackoff,
        response,
        seedDocumentBuffer,
        targetKey,
      };
      setConnectionAttempt((previousAttempt) => previousAttempt + 1);
    };

    const joinCurrentVersion = async () => {
      const { signal } = currentVersionAbortController;
      return await waitForFolioCollaborationSeed({
        join: async () =>
          await seedClaim.track(async () => await joinRoom(signal)),
        ownClaim: seedClaim.held,
        signal,
      });
    };

    /** All of the current version that the network may still refuse. */
    const fetchCurrentVersion = async () => {
      const joined = await joinCurrentVersion();
      if (joined.isErr()) {
        return joined;
      }
      const response = joined.value;
      return await Result.tryPromise({
        try: async (): Promise<HandedJoin> => {
          const [seedDocumentBuffer] = await Promise.all([
            fetchSeedDocumentBuffer(
              response.seedDownloadUrl,
              currentVersionAbortController.signal,
            ),
            loadCollaborationRuntimeModules(),
          ]);
          return { response, seedDocumentBuffer };
        },
        catch: (cause) => cause,
      });
    };

    const isKept = () => lifecycle.phase === "kept";
    const openCurrentVersion = async () => {
      if (!isKept()) {
        return;
      }
      const fetched = await fetchCurrentVersion();
      if (!isKept()) {
        return;
      }
      if (fetched.isErr()) {
        notifyUserError(fetched.error, getEditOpenFailedMessage());
        return;
      }
      // The text is given up only for a version that is here to be shown.
      send({ type: "currentVersionOpened" });
      startOver(fetched.value);
    };
    const releaseUnsentText = () => {
      setHeld(null);
    };

    detached(
      (async () => {
        const data =
          cachedJoin !== null
            ? cachedJoin.response
            : (
                await waitForFolioCollaborationSeed({
                  join: async () =>
                    await joinRoom(generationRejoinAbortController.signal),
                  signal: generationRejoinAbortController.signal,
                })
              ).unwrap("Collaborative room preparation failed");
        if (isOver()) {
          return;
        }
        if (data.snapshotRecovery === "unsaved-changes-discarded") {
          notifyUserProblem("docx-collaboration", getSnapshotRecoveryMessage());
        }

        const roomId = data.roomId;
        let credentials = {
          token: data.token,
          expiresAt: new Date(data.tokenExpiresAt).getTime(),
        };
        const seedDocumentBuffer =
          cachedJoin?.seedDocumentBuffer ??
          (await fetchSeedDocumentBuffer(
            data.seedDownloadUrl,
            generationRejoinAbortController.signal,
          ));
        if (isOver()) {
          return;
        }

        const { hocuspocus, yjs } = await loadCollaborationRuntimeModules();
        // The room was seeded from these bytes; a room seeded from others
        // refuses the editor.
        const roomSnapshot = await canonicalSnapshotId(seedDocumentBuffer);
        if (isOver()) {
          return;
        }

        const refreshTokenIfNeeded = async () => {
          const current = credentials;
          if (
            Number.isFinite(current.expiresAt) &&
            Temporal.Now.instant().epochMilliseconds <
              current.expiresAt - FOLIO_COLLAB_TOKEN_REFRESH_LEEWAY_MS
          ) {
            return current.token;
          }
          const refreshed = v.parse(
            refreshResponseSchema,
            await refreshFolioCollaborationToken({
              roomId,
              token: current.token,
            }),
          );
          // A rejoin or another refresh may already have replaced this grant.
          if (isOver() || credentials !== current) {
            return credentials.token;
          }
          credentials = {
            token: refreshed.token,
            expiresAt: new Date(refreshed.tokenExpiresAt).getTime(),
          };
          if (!refreshed.canEdit) {
            send({ type: "accessRevoked" });
          }
          return credentials.token;
        };

        /** Joins again if the event takes the room into a rejoin. */
        const rejoinAfter = (
          reason:
            | { type: "authenticationFailed"; message: string }
            | { type: "rejoinRequired" },
        ) => {
          const activeProvider =
            provider ?? panic("A room without a provider cannot rejoin.");
          const socket: RoomSocket =
            activeProvider.configuration.websocketProvider.status ===
            hocuspocus.WebSocketStatus.Disconnected
              ? "closed"
              : "open";
          const previousPhase = lifecycle.phase;
          const { phase } = send({ ...reason, socket });
          if (previousPhase === "rejoining" || phase !== "rejoining") {
            return;
          }

          activeProvider.disconnect();
          const rejoin = new Promise<void>((resolve, reject) => {
            let reportedFailure = false;
            const waitForTurn = async () => {
              const waitMs = rejoinBackoff.remainingMs();
              if (waitMs === 0) {
                return Result.ok(undefined);
              }
              const waited = await Result.tryPromise({
                try: async () =>
                  await sleep(waitMs, {
                    signal: generationRejoinAbortController.signal,
                  }),
                catch: (cause) => cause,
              });
              if (Result.isError(waited)) {
                const { signal } = generationRejoinAbortController;
                if (
                  !signal.aborted ||
                  !Object.is(waited.error, signal.reason)
                ) {
                  return waited;
                }
              }
              return Result.ok(undefined);
            };
            const runAttempt = () => {
              const attempt = (async () => {
                const waited = await waitForTurn();
                if (Result.isError(waited)) {
                  reject(
                    new CollaborationGenerationRejoinError({
                      cause: waited.error,
                      message: "Collaboration generation retry failed.",
                    }),
                  );
                  return;
                }
                if (isOver()) {
                  resolve();
                  return;
                }
                const rejoinResult = await Result.tryPromise({
                  try: async () =>
                    await seedClaim.track(
                      async () =>
                        await joinRoom(generationRejoinAbortController.signal),
                    ),
                  catch: (cause) => cause,
                });
                rejoinBackoff.answered();
                if (isOver()) {
                  resolve();
                  return;
                }
                if (Result.isError(rejoinResult)) {
                  const status = httpFailureStatus(rejoinResult.error);
                  if (!reportedFailure) {
                    reportedFailure = true;
                    getAnalytics().captureError(rejoinResult.error, {
                      fingerprintKey:
                        "useFolioCollaborationRoom.startGenerationRejoin.runAttempt:failure",
                      scope: {
                        type: "handler",
                        handlerId:
                          "useFolioCollaborationRoom.startGenerationRejoin.runAttempt:failure",
                      },
                    });
                  }
                  // The matter access check conceals inaccessible documents with a 404.
                  if (status === 403 || status === 404) {
                    send({
                      type: "rejoinFailed",
                      message: getEditPermissionDeniedMessage(),
                    });
                    resolve();
                    return;
                  }
                  runAttempt();
                  return;
                }

                const rejoined = rejoinResult.value;
                if (
                  rejoined.roomId !== roomId ||
                  rejoined.roomName !== data.roomName
                ) {
                  panic("Collaboration room identity changed during rejoin.");
                }

                // The server hands a seed out again only at a new generation:
                // either way the room starts over.
                if (
                  rejoined.shouldSeed ||
                  rejoined.generation !== data.generation
                ) {
                  seedReceiptAbortController.abort();
                  if (send({ type: "roomReplaced" }).phase === "replaced") {
                    startOver({ response: rejoined, seedDocumentBuffer: null });
                  }
                  resolve();
                  return;
                }

                credentials = {
                  token: rejoined.token,
                  expiresAt: new Date(rejoined.tokenExpiresAt).getTime(),
                };
                send({ type: "rejoined" });
                resolve();
              })();
              detached(
                attempt.catch((error: unknown) =>
                  reject(
                    new CollaborationGenerationRejoinError({
                      cause: error,
                      message: "Collaboration generation rejoin failed.",
                    }),
                  ),
                ),
                "use-folio-collaboration-room.generation-rejoin-attempt",
              );
            };
            runAttempt();
          }).catch((error: unknown) => {
            if (isOver()) {
              return;
            }
            getAnalytics().captureError(error, {
              fingerprintKey:
                "useFolioCollaborationRoom.startGenerationRejoin:failure",
              scope: {
                type: "handler",
                handlerId:
                  "useFolioCollaborationRoom.startGenerationRejoin:failure",
              },
            });
            send({
              type: "rejoinFailed",
              message: getEditOpenFailedMessage(),
            });
          });
          detached(rejoin, "use-folio-collaboration-room.generation-rejoin");
        };

        const ydoc = new yjs.Doc();
        collaborationDocument = ydoc;
        // The room follows the journal while the provider is synced with the
        // server; its requests wait in the document's inbox otherwise.
        const { connection: roomConnection, setConnected: setRoomConnected } =
          createRoomConnection();
        provider = new hocuspocus.HocuspocusProvider({
          document: ydoc,
          name: data.roomName,
          onAuthenticated: ({ scope }) => {
            send({
              type: "authenticated",
              access: scope === "readonly" ? "readOnly" : "editable",
            });
          },
          onAuthenticationFailed: () => {
            rejoinAfter({
              type: "authenticationFailed",
              message: getEditPermissionDeniedMessage(),
            });
          },
          onClose: ({ event }) => {
            setRoomConnected(false);
            if (event.code === FOLIO_COLLAB_GENERATION_RETRY_CLOSE_CODE) {
              rejoinAfter({ type: "rejoinRequired" });
              return;
            }
            send({ type: "connectionLost" });
          },
          onStateless: ({ payload }) => {
            const parsed = v.safeParse(flushResponseSchema, payload);
            if (!parsed.success) {
              return;
            }
            const { requestId, snapshotRevision } = parsed.output;
            const pending = pendingFlushes.get(requestId);
            if (pending === undefined) {
              return;
            }
            clearTimeout(pending.timer);
            pendingFlushes.delete(requestId);
            pending.resolve(snapshotRevision);
          },
          onStatus: ({ status }) => {
            if (
              status === hocuspocus.WebSocketStatus.Disconnected ||
              status === hocuspocus.WebSocketStatus.Connecting
            ) {
              setRoomConnected(false);
              send({ type: "connectionLost" });
            }
            if (status === hocuspocus.WebSocketStatus.Disconnected) {
              // The provider reports a close to each listener in turn; it
              // takes a new connection only once all of them have run.
              queueMicrotask(() => {
                send({ type: "socketClosed" });
              });
            }
          },
          onSynced: ({ state: isSynced }) => {
            setRoomConnected(isSynced);
            send({ type: isSynced ? "synced" : "connectionLost" });
          },
          token: refreshTokenIfNeeded,
          url: collabUrl,
        });

        const connectedProvider = provider;
        const awareness = connectedProvider.awareness;
        if (!awareness) {
          connectedProvider.destroy();
          failRoom(getEditOpenFailedMessage());
          return;
        }
        const awarenessUser = getAwarenessUser();
        if (awarenessUser === null) {
          panic("Collaboration awareness identity is unavailable.");
        }
        awareness.setLocalStateField("user", awarenessUser);

        let mutationRevision = { document: 0, local: 0 };
        ydoc.on("afterTransaction", (transaction) => {
          mutationRevision = advanceFolioCollaborationMutationRevision({
            current: mutationRevision,
            hasChanges:
              transaction.changed.size > 0 ||
              transaction.deleteSet.clients.size > 0,
            local: transaction.local,
          });
        });

        const acknowledgeSeed = (seedBytes: Uint8Array) => {
          const isCurrentReceipt = () =>
            !isOver() && !seedReceiptAbortController.signal.aborted;
          let reportedFailure = false;
          const reportFailure = (error: unknown) => {
            if (reportedFailure || !isCurrentReceipt()) {
              return;
            }
            reportedFailure = true;
            getAnalytics().captureError(error, {
              fingerprintKey:
                "useFolioCollaborationRoom.acknowledgeSeed:failure",
              scope: {
                type: "handler",
                handlerId: "useFolioCollaborationRoom.acknowledgeSeed:failure",
              },
            });
            notifyUserError(error, getEditOpenFailedMessage());
          };
          detached(
            completeFolioSeedReceipt({
              snapshotBytes: seedBytes,
              acknowledge: async (snapshotSha256Hex) => {
                await refreshTokenIfNeeded();
                if (!isCurrentReceipt()) {
                  return;
                }
                await acknowledgeFolioCollaborationSeed({
                  roomId,
                  token: credentials.token,
                  snapshotSha256Hex,
                });
              },
              flushSnapshot,
              isCurrent: isCurrentReceipt,
              onRetry: reportFailure,
              signal: seedReceiptAbortController.signal,
            })
              .then((receipt) => {
                if (!isCurrentReceipt()) {
                  return undefined;
                }
                switch (receipt.status) {
                  case "acknowledged":
                    send({ type: "seedAcknowledged" });
                    return undefined;
                  case "superseded":
                    return undefined;
                  case "failed":
                    if (httpFailureStatus(receipt.error) === 409) {
                      rejoinAfter({ type: "rejoinRequired" });
                      return undefined;
                    }
                    reportFailure(receipt.error);
                    // Joining again tells whether access is gone for good.
                    if (httpFailureStatus(receipt.error) === 403) {
                      rejoinAfter({ type: "rejoinRequired" });
                      return undefined;
                    }
                    failRoom(getEditOpenFailedMessage());
                    return undefined;
                  default:
                    receipt satisfies never;
                    return panic("Unhandled seed receipt outcome");
                }
              })
              .catch(reportFailure),
            "use-folio-collaboration-room.seed-receipt",
          );
        };

        // A durable cut waits for these, so the stored state holds every edit
        // made before it.
        const unconfirmedEdits = createUnconfirmedEdits();
        unconfirmedEditsRef.current = unconfirmedEdits;
        const collaboration: CanonicalRoomCollaboration = {
          snapshot: roomSnapshot,
          // A fresh actor per connection; the server vouches for the user part.
          actor: `${awarenessUser.id}:${createUuid()}`,
          user: {
            color: LOCAL_AWARENESS_PLACEHOLDER_COLOR,
            name: awarenessUser.name,
          },
          connect: () =>
            openCanonicalYjsRoom({
              awareness,
              connection: roomConnection,
              doc: ydoc,
              snapshot: roomSnapshot,
              onError: (error) => {
                getAnalytics().captureError(error, {
                  fingerprintKey: "useFolioCollaborationRoom.room:journal",
                  scope: {
                    type: "handler",
                    handlerId: "useFolioCollaborationRoom.room:journal",
                  },
                });
                if (isJournalUnreadable(error)) {
                  endConnection({
                    type: "journalUnreadable",
                    message: getEditOpenFailedMessage(),
                  });
                }
              },
            }),
          onEvent: (event) => {
            switch (event.type) {
              case "synced":
                // The authority seeded the room before it answered this
                // editor: capture that pristine state as the seed receipt.
                if (awaitsSeedReceipt(lifecycle)) {
                  send({ type: "seedSubmitted" });
                  acknowledgeSeed(yjs.encodeStateAsUpdate(ydoc));
                }
                return;
              case "pending":
                if (isOver()) {
                  return;
                }
                unconfirmedEdits.report(event.batches);
                setUnsequenced(unconfirmedEdits.isAny());
                send({
                  type: "editsChanged",
                  edits: unconfirmedEdits.isAny() ? "unconfirmed" : "confirmed",
                });
                if (unconfirmedEdits.isAny()) {
                  hasSessionChangesRef.current = true;
                }
                return;
              case "localEditRefused":
              case "leaseRefused":
                // The text the edit typed stands in the document again.
                if (event.type === "localEditRefused" && event.textReturned) {
                  return;
                }
                // The editor took the edit back out of the document.
                notifyUserProblem(
                  "docx-collaboration",
                  getEditRefusedMessage(),
                );
                return;
              case "stopped":
                getAnalytics().captureError(event.error, {
                  fingerprintKey: "useFolioCollaborationRoom.room:stopped",
                  scope: {
                    type: "handler",
                    handlerId: "useFolioCollaborationRoom.room:stopped",
                  },
                });
                failRoom(getEditOpenFailedMessage());
                return;
              default: {
                event satisfies never;
                panic("Unhandled collaboration room event");
              }
            }
          },
        };
        const flushSnapshot = async () => {
          await unconfirmedEdits.confirmed();
          connectedProvider.flushPendingUpdates();
          const documentMutationRevisionAtRequest = mutationRevision.document;
          const localMutationRevisionAtRequest = mutationRevision.local;
          const requestId = createUuid();
          const snapshotRevision = await new Promise<number>(
            (resolve, reject) => {
              const timer = setTimeout(() => {
                pendingFlushes.delete(requestId);
                reject(
                  new CollaborationFlushError({
                    message:
                      "Timed out while persisting the collaboration cut.",
                  }),
                );
              }, COLLAB_FLUSH_TIMEOUT_MS);
              pendingFlushes.set(requestId, { reject, resolve, timer });
              connectedProvider.sendStateless(
                JSON.stringify({
                  requestId,
                  type: FOLIO_COLLAB_FLUSH_REQUEST_TYPE,
                }),
              );
            },
          );
          return {
            documentMutationRevision: documentMutationRevisionAtRequest,
            localMutationRevision: localMutationRevisionAtRequest,
            snapshotRevision,
          };
        };
        if (connectedProvider.isSynced) {
          setRoomConnected(true);
        }
        send({
          type: "opened",
          contents: connectedProvider.isSynced ? "held" : "missing",
          room: {
            awareness,
            collaboration,
            flushSnapshot,
            generation: data.generation,
            getDocumentMutationRevision: () => mutationRevision.document,
            getLocalMutationRevision: () => mutationRevision.local,
            openCurrentVersion,
            releaseUnsentText,
            roomId,
            seedDocumentBuffer,
          },
          seedReceipt: data.shouldSeed ? "pending" : "acknowledged",
        });
      })().catch((error: unknown) => {
        if (isOver()) {
          return;
        }
        failRoom(userErrorFromThrown(error, getActionFailedMessage()));
      }),
      "use-folio-collaboration-room.join",
    );

    return () => {
      // Nothing shows a room that was left, so no state is told.
      lifecycle = transitionRoomLifecycle(lifecycle, { type: "disposed" });
      unconfirmedEditsRef.current = null;
      generationRejoinAbortController.abort();
      currentVersionAbortController.abort();
      seedReceiptAbortController.abort();
      for (const pending of pendingFlushes.values()) {
        clearTimeout(pending.timer);
        pending.reject(
          new CollaborationFlushError({
            message: "Collaboration closed before its snapshot was persisted.",
          }),
        );
      }
      pendingFlushes.clear();
      provider?.destroy();
      collaborationDocument?.destroy();
    };
  }, [
    canConnect,
    collabUrl,
    connectionAttempt,
    targetKey,
    entityId,
    getActionFailedMessage,
    getAwarenessUser,
    getEditOpenFailedMessage,
    getEditRefusedMessage,
    getEditPermissionDeniedMessage,
    getSnapshotRecoveryMessage,
    hasSessionChangesRef,
    propertyId,
    setState,
    setUnsequenced,
    userId,
    workspaceId,
  ]);

  return { hasUnsentText: held !== null, state };
};
