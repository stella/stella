import { panic } from "better-result";
import type { Awareness } from "y-protocols/awareness";

import type { CanonicalRoomCollaboration } from "@stll/folio-core/controller/canonicalRoomEditor";

export type FolioCollaborationRoom = {
  /** The provider's awareness: who is in the room, as the server vouches. */
  awareness: Awareness;
  collaboration: CanonicalRoomCollaboration;
  flushSnapshot: () => Promise<FolioCollaborationFlush>;
  generation: number;
  getDocumentMutationRevision: () => number;
  getLocalMutationRevision: () => number;
  roomId: string;
  seedDocumentBuffer: ArrayBuffer;
};

type FolioCollaborationFlush = {
  documentMutationRevision: number;
  localMutationRevision: number;
  snapshotRevision: number;
};

export type FolioCollaborationRoomState =
  | { status: "synced"; room: FolioCollaborationRoom }
  | { status: "reconnecting"; room: FolioCollaborationRoom }
  | { status: "readOnly"; room: FolioCollaborationRoom }
  | { status: "connecting"; room: null }
  | { status: "unavailable"; room: null; message: string | null };

export const ROOM_CONNECTING: FolioCollaborationRoomState = {
  status: "connecting",
  room: null,
};

/** What the server lets this connection do in the room. */
type RoomAccess = "editable" | "readOnly";

/** The room takes no edits until the server holds its pristine first state. */
type SeedReceipt = "pending" | "submitted" | "acknowledged";

/**
 * Facts that hold beside the connection's phase. Every combination is valid,
 * and each keeps its value while the connection drops and returns.
 */
type RoomSession = {
  access: RoomAccess;
  room: FolioCollaborationRoom;
  seedReceipt: SeedReceipt;
};

/** The phase a rejoin returns to once it settles. */
type RejoinResumePhase = "connecting" | "authenticated" | "reconnecting";

export type RoomLifecycle =
  /** The join and the seed download; there is no room yet. */
  | { phase: "preparing" }
  /** The server has not accepted this connection yet. */
  | { phase: "connecting"; session: RoomSession }
  /**
   * The server refused the first connection. The provider still retries, so
   * a later attempt may be accepted.
   */
  | { phase: "refused"; message: string; session: RoomSession }
  /** Accepted, but the editor has never held the room's contents. */
  | { phase: "authenticated"; session: RoomSession }
  | { phase: "synced"; session: RoomSession }
  /** Offline with the room's contents on screen. */
  | { phase: "reconnecting"; session: RoomSession }
  /** Disconnected on purpose while the join endpoint is asked again. */
  | {
      phase: "rejoining";
      resume: RejoinResumePhase;
      session: RoomSession;
    }
  /** Terminal: the room failed and this connection never returns to it. */
  | { phase: "ended"; message: string }
  /** Terminal: the hook left the room. */
  | { phase: "disposed" };

export const ROOM_PREPARING: RoomLifecycle = { phase: "preparing" };

export type RoomLifecycleEvent =
  | {
      type: "opened";
      connection: "connecting" | "synced";
      room: FolioCollaborationRoom;
      seedReceipt: "pending" | "acknowledged";
    }
  | { type: "authenticated"; access: RoomAccess }
  | { type: "authenticationFailed"; message: string }
  | { type: "synced" }
  | { type: "connectionLost" }
  | { type: "accessRevoked" }
  | { type: "seedSubmitted" }
  | { type: "seedAcknowledged" }
  | { type: "rejoinRequired" }
  | { type: "rejoinDenied" }
  | { type: "rejoinFailed" }
  | { type: "rejoined"; seedReceipt: "pending" | "acknowledged" }
  | { type: "failed"; message: string }
  | { type: "disposed" };

type LifecycleWithSession = Extract<RoomLifecycle, { session: RoomSession }>;

/** The same phase with other session facts. */
const withSession = (
  state: LifecycleWithSession,
  session: RoomSession,
): LifecycleWithSession => {
  switch (state.phase) {
    case "connecting":
      return { phase: "connecting", session };
    case "refused":
      return { phase: "refused", message: state.message, session };
    case "authenticated":
      return { phase: "authenticated", session };
    case "synced":
      return { phase: "synced", session };
    case "reconnecting":
      return { phase: "reconnecting", session };
    case "rejoining":
      return { phase: "rejoining", resume: state.resume, session };
    default:
      state satisfies never;
      return panic("Unhandled collaboration room phase");
  }
};

const withAccess = (
  state: LifecycleWithSession,
  access: RoomAccess,
): LifecycleWithSession =>
  state.session.access === access
    ? state
    : withSession(state, {
        access,
        room: state.session.room,
        seedReceipt: state.session.seedReceipt,
      });

const withSeedReceipt = (
  state: LifecycleWithSession,
  seedReceipt: SeedReceipt,
): LifecycleWithSession =>
  state.session.seedReceipt === seedReceipt
    ? state
    : withSession(state, {
        access: state.session.access,
        room: state.session.room,
        seedReceipt,
      });

/** The phase once the connection is gone; what was reached before stays. */
const offlinePhase = (state: LifecycleWithSession): RejoinResumePhase => {
  switch (state.phase) {
    case "connecting":
    case "refused":
      return "connecting";
    case "authenticated":
      return "authenticated";
    case "synced":
    case "reconnecting":
      return "reconnecting";
    case "rejoining":
      return state.resume;
    default:
      state satisfies never;
      return panic("Unhandled collaboration room phase");
  }
};

const loseConnection = (state: LifecycleWithSession): LifecycleWithSession => {
  const phase = offlinePhase(state);
  return state.phase === "rejoining" || state.phase === phase
    ? state
    : { phase, session: state.session };
};

const startRejoin = (state: LifecycleWithSession): LifecycleWithSession =>
  state.phase === "rejoining"
    ? state
    : {
        phase: "rejoining",
        resume: offlinePhase(state),
        session: state.session,
      };

const settleRejoin = (state: LifecycleWithSession): LifecycleWithSession =>
  state.phase === "rejoining"
    ? { phase: state.resume, session: state.session }
    : state;

const acceptConnection = (
  state: LifecycleWithSession,
): LifecycleWithSession => {
  switch (state.phase) {
    case "connecting":
    case "refused":
      return { phase: "authenticated", session: state.session };
    case "authenticated":
    case "synced":
    case "reconnecting":
      return state;
    case "rejoining":
      // The rejoin replaces this connection, so only the grant counts.
      return state.resume === "connecting"
        ? {
            phase: "rejoining",
            resume: "authenticated",
            session: state.session,
          }
        : state;
    default:
      state satisfies never;
      return panic("Unhandled collaboration room phase");
  }
};

const refuseConnection = (
  state: LifecycleWithSession,
  message: string,
): LifecycleWithSession => {
  switch (state.phase) {
    case "connecting":
    case "refused":
      return { phase: "refused", message, session: state.session };
    case "authenticated":
    case "synced":
    case "reconnecting":
      // Accepted before: the grant went stale, and a new join renews it.
      return startRejoin(state);
    case "rejoining":
      return state;
    default:
      state satisfies never;
      return panic("Unhandled collaboration room phase");
  }
};

const syncConnection = (state: LifecycleWithSession): LifecycleWithSession => {
  if (state.phase === "rejoining") {
    return state.resume === "reconnecting"
      ? state
      : {
          phase: "rejoining",
          resume: "reconnecting",
          session: state.session,
        };
  }
  return state.phase === "synced"
    ? state
    : { phase: "synced", session: state.session };
};

const transitionSession = (
  state: LifecycleWithSession,
  event: RoomLifecycleEvent,
): RoomLifecycle => {
  switch (event.type) {
    case "opened":
      return panic("The collaboration room is already open");
    case "authenticated":
      return withAccess(acceptConnection(state), event.access);
    case "authenticationFailed":
      return refuseConnection(state, event.message);
    case "synced":
      return syncConnection(state);
    case "connectionLost":
      return loseConnection(state);
    case "accessRevoked":
      return withAccess(state, "readOnly");
    case "seedSubmitted":
      return state.session.seedReceipt === "pending"
        ? withSeedReceipt(state, "submitted")
        : state;
    case "seedAcknowledged":
      return withSeedReceipt(state, "acknowledged");
    case "rejoinRequired":
      return startRejoin(state);
    case "rejoinDenied":
      return withAccess(settleRejoin(state), "readOnly");
    case "rejoinFailed":
      return settleRejoin(state);
    case "rejoined":
      // A receipt already on its way outlives the rejoin.
      return event.seedReceipt === "acknowledged"
        ? withSeedReceipt(settleRejoin(state), "acknowledged")
        : settleRejoin(state);
    case "failed":
      return { phase: "ended", message: event.message };
    case "disposed":
      return { phase: "disposed" };
    default:
      event satisfies never;
      return panic("Unhandled collaboration room event");
  }
};

/** Before the room opens, only its opening, a failure and leaving count. */
const transitionPreparing = (
  state: Extract<RoomLifecycle, { phase: "preparing" }>,
  event: RoomLifecycleEvent,
): RoomLifecycle => {
  switch (event.type) {
    case "opened":
      return {
        phase: event.connection,
        session: {
          access: "editable",
          room: event.room,
          seedReceipt: event.seedReceipt,
        },
      };
    case "failed":
      return { phase: "ended", message: event.message };
    case "disposed":
      return { phase: "disposed" };
    case "authenticated":
    case "authenticationFailed":
    case "synced":
    case "connectionLost":
    case "accessRevoked":
    case "seedSubmitted":
    case "seedAcknowledged":
    case "rejoinRequired":
    case "rejoinDenied":
    case "rejoinFailed":
    case "rejoined":
      return state;
    default:
      event satisfies never;
      return panic("Unhandled collaboration room event");
  }
};

/**
 * The only way a room connection changes phase. The state itself comes back
 * when the event changes nothing.
 */
export const transitionRoomLifecycle = (
  state: RoomLifecycle,
  event: RoomLifecycleEvent,
): RoomLifecycle => {
  switch (state.phase) {
    case "preparing":
      return transitionPreparing(state, event);
    case "connecting":
    case "refused":
    case "authenticated":
    case "synced":
    case "reconnecting":
    case "rejoining":
      return transitionSession(state, event);
    case "ended":
      return event.type === "disposed" ? { phase: "disposed" } : state;
    case "disposed":
      return state;
    default:
      state satisfies never;
      return panic("Unhandled collaboration room phase");
  }
};

/** Whether the connection is over for good. */
export const isRoomOver = (state: RoomLifecycle): boolean =>
  state.phase === "ended" || state.phase === "disposed";

/** Whether the room still needs this editor to report its first state. */
export const awaitsSeedReceipt = (state: RoomLifecycle): boolean => {
  switch (state.phase) {
    case "connecting":
    case "refused":
    case "authenticated":
    case "synced":
    case "reconnecting":
    case "rejoining":
      return state.session.seedReceipt === "pending";
    case "preparing":
    case "ended":
    case "disposed":
      return false;
    default:
      state satisfies never;
      return panic("Unhandled collaboration room phase");
  }
};

/** What the document shows; a view-only room stays so while it reconnects. */
const shownRoomState = (
  { access, room, seedReceipt }: RoomSession,
  connection: "reconnecting" | "synced",
): FolioCollaborationRoomState => {
  if (seedReceipt !== "acknowledged" || access === "readOnly") {
    return { status: "readOnly", room };
  }
  return connection === "synced"
    ? { status: "synced", room }
    : { status: "reconnecting", room };
};

/** The state the hook returns, `null` once it has left the room. */
export const publicRoomState = (
  state: RoomLifecycle,
): FolioCollaborationRoomState | null => {
  switch (state.phase) {
    case "preparing":
    case "connecting":
    case "authenticated":
      // An editor binds only to a document that holds the room's contents.
      return ROOM_CONNECTING;
    case "synced":
      return shownRoomState(state.session, "synced");
    case "reconnecting":
      return shownRoomState(state.session, "reconnecting");
    case "rejoining":
      return state.resume === "reconnecting"
        ? shownRoomState(state.session, "reconnecting")
        : ROOM_CONNECTING;
    case "refused":
    case "ended":
      return { status: "unavailable", room: null, message: state.message };
    case "disposed":
      return null;
    default:
      state satisfies never;
      return panic("Unhandled collaboration room phase");
  }
};
