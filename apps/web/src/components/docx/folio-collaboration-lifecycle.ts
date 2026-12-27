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
  /**
   * Leaves a kept document for the current version. It stays on screen when
   * the version cannot be joined, and the person is told.
   */
  openCurrentVersion: () => Promise<void>;
  /**
   * The person gives the text only this editor has up: from here the document
   * goes as soon as nothing asks for its room.
   */
  releaseUnsentText: () => void;
  roomId: string;
  seedDocumentBuffer: ArrayBuffer;
};

type FolioCollaborationFlush = {
  documentMutationRevision: number;
  localMutationRevision: number;
  snapshotRevision: number;
};

/**
 * Why a document stays on screen after its room is gone:
 * - `newerVersion`: the room started over from another version.
 * - `stopped`: this editor can no longer follow the room.
 */
export type KeptDocumentReason = "newerVersion" | "stopped";

export type FolioCollaborationRoomState =
  | { status: "synced"; room: FolioCollaborationRoom }
  | { status: "reconnecting"; room: FolioCollaborationRoom }
  | { status: "readOnly"; room: FolioCollaborationRoom }
  | {
      status: "kept";
      reason: KeptDocumentReason;
      room: FolioCollaborationRoom;
    }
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

/** Whether the room confirmed every edit made here. */
type LocalEdits = "confirmed" | "unconfirmed";

/**
 * A room the server has not accepted this connection to. What the connection
 * may do there is unknown, so there is no access to read.
 */
type UngrantedSession = {
  /** Contents that came before the grant are shown once it arrives. */
  contents: "missing" | "held";
  room: FolioCollaborationRoom;
  seedReceipt: SeedReceipt;
};

/**
 * A room the server granted access to. These facts hold beside the phase and
 * keep their value while the connection drops and returns.
 */
type GrantedSession = {
  access: RoomAccess;
  edits: LocalEdits;
  room: FolioCollaborationRoom;
  seedReceipt: SeedReceipt;
};

/** The phases a room can be in without a connection. */
type OfflinePhase =
  | { phase: "connecting"; session: UngrantedSession }
  /**
   * The server refused the first connection. The provider still retries, and
   * the refusal stays shown until a retry is accepted.
   */
  | { phase: "refused"; message: string; session: UngrantedSession }
  /** Accepted, but the editor has never held the room's contents. */
  | { phase: "authenticated"; session: GrantedSession }
  /** Offline with the room's contents on screen. */
  | { phase: "reconnecting"; session: GrantedSession };

type LivePhase = OfflinePhase | { phase: "synced"; session: GrantedSession };

/**
 * Disconnected on purpose while the join endpoint is asked again. The provider
 * connects only over a closed socket, so both have to happen before the room
 * goes back to `offline`.
 */
type RejoiningPhase = {
  phase: "rejoining";
  awaits: "join" | "joinAndSocketClose" | "socketClose";
  offline: OfflinePhase;
};

export type RoomLifecycle =
  /** The join and the seed download; there is no room yet. */
  | { phase: "preparing" }
  | LivePhase
  | RejoiningPhase
  /**
   * The connection is over, and the document stays readable with whatever was
   * never sent. Only the person leaves it, for the current version.
   */
  | {
      phase: "kept";
      reason: KeptDocumentReason;
      room: FolioCollaborationRoom;
    }
  /** Terminal: another connection opens the room's current version. */
  | { phase: "replaced" }
  /**
   * Terminal: the last document stays readable, and nothing changes it. An
   * edit the room had not confirmed by then stays in it, and nowhere else.
   */
  | { phase: "viewOnly"; edits: LocalEdits; room: FolioCollaborationRoom }
  /** Terminal: the room failed and this connection never returns to it. */
  | { phase: "ended"; message: string }
  /** Terminal: the hook left the room. */
  | { phase: "disposed" };

export const ROOM_PREPARING: RoomLifecycle = { phase: "preparing" };

/** The provider's socket when a rejoin starts. */
export type RoomSocket = "closed" | "open";

export type RoomLifecycleEvent =
  | {
      type: "opened";
      contents: "missing" | "held";
      room: FolioCollaborationRoom;
      seedReceipt: "pending" | "acknowledged";
    }
  | { type: "authenticated"; access: RoomAccess }
  | { type: "authenticationFailed"; message: string; socket: RoomSocket }
  | { type: "synced" }
  | { type: "connectionLost" }
  /** The provider would open a new socket if it were asked to. */
  | { type: "socketClosed" }
  | { type: "accessRevoked" }
  | { type: "editsChanged"; edits: LocalEdits }
  | { type: "seedSubmitted" }
  | { type: "seedAcknowledged" }
  | { type: "rejoinRequired"; socket: RoomSocket }
  /** The join endpoint refused, or failed in a way no retry repairs. */
  | { type: "rejoinFailed"; message: string }
  /** The room as it was: the server seeded it, or it would be a new one. */
  | { type: "rejoined" }
  /** The join answered with a room that starts over from another version. */
  | { type: "roomReplaced" }
  /** The person asked for the current version, and it can be joined. */
  | { type: "currentVersionOpened" }
  /** The room's journal cannot be read, so nothing more is confirmed. */
  | { type: "journalUnreadable"; message: string }
  | { type: "failed"; message: string }
  | { type: "disposed" };

const holdContents = (
  session: UngrantedSession,
  contents: UngrantedSession["contents"],
): UngrantedSession =>
  session.contents === contents
    ? session
    : { contents, room: session.room, seedReceipt: session.seedReceipt };

const goOffline = (state: LivePhase): OfflinePhase => {
  switch (state.phase) {
    case "connecting": {
      const session = holdContents(state.session, "missing");
      return session === state.session
        ? state
        : { phase: "connecting", session };
    }
    case "refused": {
      const session = holdContents(state.session, "missing");
      return session === state.session
        ? state
        : { phase: "refused", message: state.message, session };
    }
    case "authenticated":
    case "reconnecting":
      return state;
    case "synced":
      return { phase: "reconnecting", session: state.session };
    default:
      state satisfies never;
      return panic("Unhandled collaboration room phase");
  }
};

const grantAccess = (state: LivePhase, access: RoomAccess): LivePhase => {
  switch (state.phase) {
    case "connecting":
    case "refused": {
      const { contents, room, seedReceipt } = state.session;
      return {
        phase: contents === "held" ? "synced" : "authenticated",
        session: { access, edits: "confirmed", room, seedReceipt },
      };
    }
    case "authenticated":
    case "reconnecting":
    case "synced":
      return state.session.access === access
        ? state
        : {
            phase: state.phase,
            session: {
              access,
              edits: state.session.edits,
              room: state.session.room,
              seedReceipt: state.session.seedReceipt,
            },
          };
    default:
      state satisfies never;
      return panic("Unhandled collaboration room phase");
  }
};

/** Access can only be taken from a connection that was given it. */
const revokeAccess = (state: LivePhase): LivePhase => {
  switch (state.phase) {
    case "connecting":
    case "refused":
      return state;
    case "authenticated":
    case "reconnecting":
    case "synced":
      return grantAccess(state, "readOnly");
    default:
      state satisfies never;
      return panic("Unhandled collaboration room phase");
  }
};

const syncContents = (state: LivePhase): LivePhase => {
  switch (state.phase) {
    case "connecting": {
      const session = holdContents(state.session, "held");
      return session === state.session
        ? state
        : { phase: "connecting", session };
    }
    case "refused": {
      const session = holdContents(state.session, "held");
      return session === state.session
        ? state
        : { phase: "refused", message: state.message, session };
    }
    case "authenticated":
    case "reconnecting":
      return { phase: "synced", session: state.session };
    case "synced":
      return state;
    default:
      state satisfies never;
      return panic("Unhandled collaboration room phase");
  }
};

const setSeedReceipt = (
  state: LivePhase,
  seedReceipt: SeedReceipt,
): LivePhase => {
  if (state.session.seedReceipt === seedReceipt) {
    return state;
  }
  switch (state.phase) {
    case "connecting":
    case "refused": {
      const session = {
        contents: state.session.contents,
        room: state.session.room,
        seedReceipt,
      };
      return state.phase === "refused"
        ? { phase: "refused", message: state.message, session }
        : { phase: "connecting", session };
    }
    case "authenticated":
    case "reconnecting":
    case "synced":
      return {
        phase: state.phase,
        session: {
          access: state.session.access,
          edits: state.session.edits,
          room: state.session.room,
          seedReceipt,
        },
      };
    default:
      state satisfies never;
      return panic("Unhandled collaboration room phase");
  }
};

/** An editor that was never let in has made no edit. */
const setEdits = (state: LivePhase, edits: LocalEdits): LivePhase => {
  switch (state.phase) {
    case "connecting":
    case "refused":
      return state;
    case "authenticated":
    case "reconnecting":
    case "synced":
      return state.session.edits === edits
        ? state
        : {
            phase: state.phase,
            session: {
              access: state.session.access,
              edits,
              room: state.session.room,
              seedReceipt: state.session.seedReceipt,
            },
          };
    default:
      state satisfies never;
      return panic("Unhandled collaboration room phase");
  }
};

const holdsUnconfirmedEdits = (state: LivePhase): boolean => {
  switch (state.phase) {
    case "connecting":
    case "refused":
      return false;
    case "authenticated":
    case "reconnecting":
    case "synced":
      return state.session.edits === "unconfirmed";
    default:
      state satisfies never;
      return panic("Unhandled collaboration room phase");
  }
};

/** A room that is gone takes no edits with it that it never confirmed. */
const endRoom = (state: LivePhase, message: string): RoomLifecycle =>
  holdsUnconfirmedEdits(state)
    ? { phase: "kept", reason: "stopped", room: state.session.room }
    : { phase: "ended", message };

const replaceRoom = (state: LivePhase): RoomLifecycle =>
  holdsUnconfirmedEdits(state)
    ? { phase: "kept", reason: "newerVersion", room: state.session.room }
    : { phase: "replaced" };

/**
 * What an unreadable journal says of the edits is unknown too, so a document
 * on screen stays there whether or not any is known to be unconfirmed.
 */
const loseJournal = (state: LivePhase, message: string): RoomLifecycle => {
  switch (state.phase) {
    case "connecting":
    case "refused":
    case "authenticated":
      return endRoom(state, message);
    case "reconnecting":
    case "synced":
      return { phase: "kept", reason: "stopped", room: state.session.room };
    default:
      state satisfies never;
      return panic("Unhandled collaboration room phase");
  }
};

const startRejoin = (state: LivePhase, socket: RoomSocket): RejoiningPhase => ({
  phase: "rejoining",
  awaits: socket === "closed" ? "join" : "joinAndSocketClose",
  offline: goOffline(state),
});

const refuseConnection = (
  state: LivePhase,
  { message, socket }: { message: string; socket: RoomSocket },
): LivePhase | RejoiningPhase => {
  switch (state.phase) {
    case "connecting":
      return { phase: "refused", message, session: state.session };
    case "refused":
      return state.message === message
        ? state
        : { phase: "refused", message, session: state.session };
    case "authenticated":
    case "reconnecting":
    case "synced":
      // Accepted before: the grant went stale, and a new join renews it.
      return startRejoin(state, socket);
    default:
      state satisfies never;
      return panic("Unhandled collaboration room phase");
  }
};

/** Events that come before the room opened have no room to change. */
const transitionPreparing = (
  state: Extract<RoomLifecycle, { phase: "preparing" }>,
  event: RoomLifecycleEvent,
): RoomLifecycle =>
  event.type === "opened"
    ? {
        phase: "connecting",
        session: {
          contents: event.contents,
          room: event.room,
          seedReceipt: event.seedReceipt,
        },
      }
    : state;

/** What happens to an open room beyond its end. */
type RoomEvent = Exclude<
  RoomLifecycleEvent,
  {
    type:
      | "currentVersionOpened"
      | "disposed"
      | "failed"
      | "journalUnreadable"
      | "opened";
  }
>;

/** What an event of the connection does to a room, joined again or not. */
const transitionLive = (
  state: LivePhase,
  event: RoomEvent,
): LivePhase | RejoiningPhase => {
  switch (event.type) {
    case "authenticated":
      return grantAccess(state, event.access);
    case "authenticationFailed":
      return refuseConnection(state, event);
    case "synced":
      return syncContents(state);
    case "connectionLost":
      return goOffline(state);
    case "accessRevoked":
      return revokeAccess(state);
    case "editsChanged":
      return setEdits(state, event.edits);
    case "seedSubmitted":
      return state.session.seedReceipt === "pending"
        ? setSeedReceipt(state, "submitted")
        : state;
    case "seedAcknowledged":
      return setSeedReceipt(state, "acknowledged");
    case "rejoinRequired":
      return startRejoin(state, event.socket);
    case "socketClosed":
    case "rejoinFailed":
    case "rejoined":
    case "roomReplaced":
      return state;
    default:
      event satisfies never;
      return panic("Unhandled collaboration room event");
  }
};

/** A room whose join is over keeps its document, if it ever showed one. */
const endRejoin = (offline: OfflinePhase, message: string): RoomLifecycle =>
  offline.phase === "reconnecting"
    ? {
        phase: "viewOnly",
        edits: offline.session.edits,
        room: offline.session.room,
      }
    : { phase: "ended", message };

const withOffline = (
  state: RejoiningPhase,
  offline: OfflinePhase,
): RejoiningPhase =>
  offline === state.offline
    ? state
    : { phase: "rejoining", awaits: state.awaits, offline };

const transitionRejoining = (
  state: RejoiningPhase,
  event: RoomEvent,
): RoomLifecycle => {
  switch (event.type) {
    case "authenticationFailed":
    case "rejoinRequired":
      return state;
    case "rejoinFailed":
      return endRejoin(state.offline, event.message);
    case "roomReplaced":
      return replaceRoom(state.offline);
    case "rejoined": {
      const offline = goOffline(setSeedReceipt(state.offline, "acknowledged"));
      return state.awaits === "join"
        ? offline
        : withOffline(
            state.awaits === "socketClose"
              ? state
              : {
                  phase: "rejoining",
                  awaits: "socketClose",
                  offline: state.offline,
                },
            offline,
          );
    }
    case "socketClosed":
      if (state.awaits === "join") {
        return state;
      }
      return state.awaits === "socketClose"
        ? state.offline
        : { phase: "rejoining", awaits: "join", offline: state.offline };
    case "authenticated":
    case "synced":
    case "connectionLost":
    case "accessRevoked":
    case "editsChanged":
    case "seedSubmitted":
    case "seedAcknowledged": {
      // The socket being closed may still deliver: its facts count, but the
      // room stays offline.
      const next = transitionLive(state.offline, event);
      return next.phase === "rejoining"
        ? panic("A rejoin cannot start within another")
        : withOffline(state, goOffline(next));
    }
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
  if (state.phase === "disposed" || event.type === "disposed") {
    return state.phase === "disposed" ? state : { phase: "disposed" };
  }
  if (state.phase === "kept" && event.type === "currentVersionOpened") {
    return { phase: "replaced" };
  }
  if (isRoomOver(state)) {
    return state;
  }
  if (state.phase === "preparing") {
    return event.type === "failed"
      ? { phase: "ended", message: event.message }
      : transitionPreparing(state, event);
  }
  const room = state.phase === "rejoining" ? state.offline : state;
  if (event.type === "failed") {
    return endRoom(room, event.message);
  }
  if (event.type === "journalUnreadable") {
    return loseJournal(room, event.message);
  }
  if (event.type === "opened") {
    return panic("The collaboration room is already open");
  }
  if (event.type === "currentVersionOpened") {
    return state;
  }
  return state.phase === "rejoining"
    ? transitionRejoining(state, event)
    : transitionLive(state, event);
};

type OverPhase = Extract<
  RoomLifecycle,
  { phase: "disposed" | "ended" | "kept" | "replaced" | "viewOnly" }
>;

/** Whether the connection is over for good. */
export const isRoomOver = (state: RoomLifecycle): state is OverPhase => {
  switch (state.phase) {
    case "disposed":
    case "ended":
    case "kept":
    case "replaced":
    case "viewOnly":
      return true;
    case "preparing":
    case "connecting":
    case "refused":
    case "authenticated":
    case "synced":
    case "reconnecting":
    case "rejoining":
      return false;
    default:
      state satisfies never;
      return panic("Unhandled collaboration room phase");
  }
};

/**
 * Whether the document may hold text only this editor has. Such a room is
 * left by the person, never because whatever asked for it stopped asking.
 */
export const holdsUnsentText = (state: RoomLifecycle): boolean => {
  switch (state.phase) {
    case "connecting":
    case "refused":
    case "authenticated":
    case "synced":
    case "reconnecting":
      return holdsUnconfirmedEdits(state);
    case "rejoining":
      return holdsUnconfirmedEdits(state.offline);
    case "kept":
      return true;
    case "viewOnly":
      return state.edits === "unconfirmed";
    case "preparing":
    case "replaced":
    case "ended":
    case "disposed":
      return false;
    default:
      state satisfies never;
      return panic("Unhandled collaboration room phase");
  }
};

/** Whether the room still needs this editor to report its first state. */
export const awaitsSeedReceipt = (state: RoomLifecycle): boolean => {
  switch (state.phase) {
    case "connecting":
    case "refused":
    case "authenticated":
    case "synced":
    case "reconnecting":
      return state.session.seedReceipt === "pending";
    case "rejoining":
      return state.offline.session.seedReceipt === "pending";
    case "preparing":
    case "kept":
    case "replaced":
    case "viewOnly":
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
  { access, room, seedReceipt }: GrantedSession,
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
    case "replaced":
      // An editor binds only to a document that holds the room's contents.
      return ROOM_CONNECTING;
    case "synced":
    case "reconnecting":
      return shownRoomState(state.session, state.phase);
    case "rejoining":
      return publicRoomState(state.offline);
    case "kept":
      return { status: "kept", reason: state.reason, room: state.room };
    case "viewOnly":
      return { status: "readOnly", room: state.room };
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
