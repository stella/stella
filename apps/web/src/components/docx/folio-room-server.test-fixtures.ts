/**
 * The collaboration server a shared document talks to: folio's own room
 * authority behind a socket and a join endpoint the test controls.
 */
import { panic } from "better-result";
import * as v from "valibot";
import { applyUpdate, Doc, encodeStateAsUpdate } from "yjs";

import {
  FOLIO_COLLAB_FLUSH_REQUEST_TYPE,
  FOLIO_COLLAB_FLUSH_RESPONSE_TYPE,
  FOLIO_COLLAB_SEED_PREPARING_CODE,
} from "@stll/api-contract/folio-collab";
import { serveCanonicalYjsRoom } from "@stll/folio-core/controller/canonicalYjsRoom";
import { FolioDocxReviewer } from "@stll/folio-core/server";

const ROOM_NAME = "room-1";
const SEED_URL = "https://files.example.test/seed.docx";
const MESSAGE = { sync: 0, auth: 2, stateless: 5 } as const;
const SYNC = { request: 0, contents: 1, update: 2 } as const;
const AUTH = { denied: 1, accepted: 2 } as const;
const CLOSED_ABNORMALLY = 1006;
const SOCKET_OPEN = 1;
/** The Yjs client whose journal entries a room takes as the server's own. */
const AUTHORITY_CLIENT_ID = 0x46_4f_4c_49;
const JOURNAL = "folio.canonical.journal";

/** The wire's integers: seven bits a byte, the lowest first. */
const wireInteger = (value: number): number[] =>
  value < 128
    ? [value]
    : [(value % 128) + 128, ...wireInteger(Math.floor(value / 128))];
const wireBytes = (bytes: Uint8Array) => [
  ...wireInteger(bytes.length),
  ...bytes,
];
const wireString = (text: string) => wireBytes(new TextEncoder().encode(text));
const readWireBytes = (message: Uint8Array): Uint8Array => {
  let length = 0;
  let scale = 1;
  for (const [index, byte] of message.entries()) {
    length += (byte % 128) * scale;
    scale *= 128;
    if (byte < 128) {
      return message.slice(index + 1, index + 1 + length);
    }
  }
  return panic("The message ended within a length");
};

const flushRequestSchema = v.pipe(
  v.string(),
  v.parseJson(),
  v.object({
    requestId: v.string(),
    type: v.literal(FOLIO_COLLAB_FLUSH_REQUEST_TYPE),
  }),
);

const tokenOf = (generation: number) => `generation-${generation}.`;

type SocketListener = (event: unknown) => void;

type RoomServer = {
  generation: number;
  joinStatus: number;
  joins: number;
  /** `silent` takes what an editor sends and never answers it. */
  network: "online" | "offline" | "silent";
  /**
   * Whether the room waits for its first state: the next join is asked for it,
   * and the ones after that have to wait.
   */
  seed: "stored" | "wanted" | "claimed";
  /** Holds a download of the seed back until it resolves. */
  seedGate: Promise<undefined> | null;
  seedReads: number;
  seedStatus: number;
};
const newServer = (): RoomServer => ({
  generation: 1,
  joinStatus: 200,
  joins: 0,
  network: "online",
  seed: "stored",
  seedGate: null,
  seedReads: 0,
  seedStatus: 200,
});

export const createRoomServer = () => {
  let state = newServer();
  let document = new Doc();
  let seed = new ArrayBuffer(0);
  let authority: { stop: () => void } | null = null;

  class RoomSocket {
    static opened: RoomSocket[] = [];
    binaryType = "arraybuffer";
    identifier = 0;
    readyState = 0;
    accepted = false;
    readonly listeners = new Map<string, Set<SocketListener>>();
    constructor() {
      RoomSocket.opened.push(this);
      queueMicrotask(() => {
        if (this.readyState !== 0) {
          return;
        }
        // Offline, the socket waits for the network instead of failing.
        if (state.network !== "offline") {
          this.open();
        }
      });
    }
    open() {
      this.readyState = SOCKET_OPEN;
      this.emit("open", {});
    }
    addEventListener(name: string, listener: SocketListener) {
      const listeners = this.listeners.get(name) ?? new Set();
      listeners.add(listener);
      this.listeners.set(name, listeners);
    }
    removeEventListener(name: string, listener: SocketListener) {
      this.listeners.get(name)?.delete(listener);
    }
    emit(name: string, event: unknown) {
      const listening = this.listeners.get(name);
      if (listening === undefined) {
        return;
      }
      for (const listener of [...listening]) {
        listener(event);
      }
    }
    close() {
      if (this.readyState > SOCKET_OPEN) {
        return;
      }
      this.readyState = 2;
      queueMicrotask(() => this.finishClose(1000));
    }
    finishClose(code: number) {
      this.readyState = 3;
      this.emit("close", { code, reason: "" });
    }
    reply(message: readonly number[]) {
      if (this.readyState === SOCKET_OPEN) {
        const data = new Uint8Array([...wireString(ROOM_NAME), ...message]);
        this.emit("message", { data: data.buffer });
      }
    }
    send(message: Uint8Array) {
      const body = message.subarray(wireString(ROOM_NAME).length);
      const [type, detail] = body;
      if (type === MESSAGE.auth) {
        // A token of an earlier generation is refused, as the API refuses it.
        this.accepted = Buffer.from(body).includes(tokenOf(state.generation));
        this.reply([
          MESSAGE.auth,
          ...(this.accepted
            ? [AUTH.accepted, ...wireString("read-write")]
            : [AUTH.denied, ...wireString("permission-denied")]),
        ]);
        return;
      }
      if (
        this.accepted &&
        type === MESSAGE.stateless &&
        state.network !== "silent"
      ) {
        const { requestId } = v.parse(
          flushRequestSchema,
          new TextDecoder("utf-8", { fatal: true }).decode(
            readWireBytes(body.subarray(1)),
          ),
        );
        const stored = {
          requestId,
          snapshotRevision: 1,
          type: FOLIO_COLLAB_FLUSH_RESPONSE_TYPE,
        };
        this.reply([MESSAGE.stateless, ...wireString(JSON.stringify(stored))]);
        return;
      }
      if (!this.accepted || type !== MESSAGE.sync) {
        return;
      }
      if (detail === SYNC.request) {
        const contents = encodeStateAsUpdate(document);
        this.reply([MESSAGE.sync, SYNC.contents, ...wireBytes(contents)]);
        const nothing = new Uint8Array([0]);
        this.reply([MESSAGE.sync, SYNC.request, ...wireBytes(nothing)]);
      } else if (state.network !== "silent") {
        applyUpdate(document, readWireBytes(body.subarray(2)));
      }
    }
  }

  const serve = async () => {
    authority?.stop();
    const served = new Doc();
    document = served;
    served.on("update", (update: Uint8Array) => {
      for (const socket of RoomSocket.opened) {
        if (document === served && socket.accepted) {
          socket.reply([MESSAGE.sync, SYNC.update, ...wireBytes(update)]);
        }
      }
    });
    const base = await FolioDocxReviewer.openRoomBase(seed.slice(0));
    authority = serveCanonicalYjsRoom({ doc: served, ...base }).unwrap(
      "The room must open",
    );
  };

  return {
    get state() {
      return state;
    },
    Socket: RoomSocket,
    open: async (contents: ArrayBuffer) => {
      seed = contents;
      await serve();
    },
    goOffline: () => {
      state.network = "offline";
      RoomSocket.opened.at(-1)?.finishClose(CLOSED_ABNORMALLY);
    },
    goOnline: () => {
      state.network = "online";
      const waiting = RoomSocket.opened.at(-1);
      if (waiting?.readyState === 0) {
        waiting.open();
      }
    },
    /** The room starts over from other contents, as a restored version does. */
    startGeneration: async (contents: ArrayBuffer) => {
      state.generation += 1;
      seed = contents;
      await serve();
    },
    writeUnreadableJournalEntry: () => {
      document.clientID = AUTHORITY_CLIENT_ID;
      document.getArray(JOURNAL).push(["unreadable"]);
    },
    /** The API's side of the room; null for a request that is not about it. */
    answer: async ({ url }: Request): Promise<Response | null> => {
      if (url === SEED_URL) {
        state.seedReads += 1;
        await state.seedGate;
        return state.seedStatus === 200
          ? new Response(seed.slice(0))
          : new Response(null, { status: state.seedStatus });
      }
      const { pathname } = new URL(url);
      if (pathname.endsWith("/folio-collab-rooms/snapshot/seed")) {
        state.seed = "stored";
        return Response.json({});
      }
      if (!pathname.endsWith("/folio-collab-rooms/join")) {
        return null;
      }
      state.joins += 1;
      if (state.seed === "claimed") {
        return Response.json(
          { code: FOLIO_COLLAB_SEED_PREPARING_CODE },
          { status: 409 },
        );
      }
      const shouldSeed = state.seed === "wanted";
      if (shouldSeed) {
        state.seed = "claimed";
      }
      return state.joinStatus === 200
        ? Response.json({
            generation: state.generation,
            roomId: ROOM_NAME,
            roomName: ROOM_NAME,
            seedDownloadUrl: SEED_URL,
            shouldSeed,
            snapshotRecovery: "none",
            token: tokenOf(state.generation),
            tokenExpiresAt: "2999-01-01T00:00:00.000Z",
          })
        : Response.json({}, { status: state.joinStatus });
    },
    reset: () => {
      authority?.stop();
      authority = null;
      RoomSocket.opened = [];
      state = newServer();
    },
  };
};
