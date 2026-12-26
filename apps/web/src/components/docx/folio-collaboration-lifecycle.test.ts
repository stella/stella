import { panic } from "better-result";
import { expect, test } from "bun:test";
import * as fc from "fast-check";
import { Awareness } from "y-protocols/awareness";
import { Doc } from "yjs";

import { assertProperty } from "@stll/property-testing";

import {
  isRoomOver,
  publicRoomState,
  ROOM_PREPARING,
  transitionRoomLifecycle,
} from "./folio-collaboration-lifecycle";
import type {
  FolioCollaborationRoom,
  RoomLifecycle,
  RoomLifecycleEvent,
} from "./folio-collaboration-lifecycle";

const room: FolioCollaborationRoom = {
  awareness: new Awareness(new Doc()),
  collaboration: {
    actor: "ada:1",
    connect: () => panic("The lifecycle never connects the editor"),
    snapshot: "snapshot-1",
  },
  flushSnapshot: () => panic("The lifecycle never flushes the room"),
  generation: 1,
  getDocumentMutationRevision: () => 0,
  getLocalMutationRevision: () => 0,
  roomId: "room-1",
  seedDocumentBuffer: new ArrayBuffer(0),
};

type LaterEvent = Exclude<RoomLifecycleEvent, { type: "opened" }>;

const seedReceipt = fc.constantFrom(
  "pending" as const,
  "acknowledged" as const,
);
const socket = fc.constantFrom("closed" as const, "open" as const);
const message = fc.constantFrom("Access denied", "Could not open");

/** One arbitrary per event, so a new event does not go ungenerated. */
const laterEvents = {
  authenticated: fc.record({
    type: fc.constant("authenticated"),
    access: fc.constantFrom("editable", "readOnly"),
  }),
  authenticationFailed: fc.record({
    type: fc.constant("authenticationFailed"),
    message,
    socket,
  }),
  synced: fc.constant({ type: "synced" }),
  connectionLost: fc.constant({ type: "connectionLost" }),
  socketClosed: fc.constant({ type: "socketClosed" }),
  accessRevoked: fc.constant({ type: "accessRevoked" }),
  seedSubmitted: fc.constant({ type: "seedSubmitted" }),
  seedAcknowledged: fc.constant({ type: "seedAcknowledged" }),
  rejoinRequired: fc.record({ type: fc.constant("rejoinRequired"), socket }),
  rejoinFailed: fc.record({ type: fc.constant("rejoinFailed"), message }),
  rejoined: fc.constant({ type: "rejoined" }),
  failed: fc.record({ type: fc.constant("failed"), message }),
  disposed: fc.constant({ type: "disposed" }),
} as const satisfies {
  [Type in LaterEvent["type"]]: fc.Arbitrary<
    Extract<LaterEvent, { type: Type }>
  >;
};
const { disposed, failed, ...liveEvents } = laterEvents;
const liveEvent: fc.Arbitrary<LaterEvent> = fc.oneof(
  ...Object.values(liveEvents),
);
const laterEvent: fc.Arbitrary<LaterEvent> = fc.oneof(
  { arbitrary: liveEvent, weight: 12 },
  { arbitrary: failed, weight: 1 },
  { arbitrary: disposed, weight: 1 },
);
const opened = fc.record({
  type: fc.constant("opened" as const),
  contents: fc.constantFrom("missing" as const, "held" as const),
  room: fc.constant(room),
  seedReceipt,
});
/** A room that fails or is left early never opens. */
const history = fc.oneof(
  {
    arbitrary: fc
      .tuple(opened, fc.array(laterEvent, { maxLength: 40 }))
      .map(([first, rest]): RoomLifecycleEvent[] => [first, ...rest]),
    weight: 9,
  },
  {
    arbitrary: fc.array(laterEvent, { maxLength: 10 }),
    weight: 1,
  },
);

type Step = {
  event: RoomLifecycleEvent;
  from: RoomLifecycle;
  to: RoomLifecycle;
};

const follow = (
  events: readonly RoomLifecycleEvent[],
  start: RoomLifecycle = ROOM_PREPARING,
) => {
  const steps: Step[] = [];
  let state = start;
  for (const event of events) {
    const to = transitionRoomLifecycle(state, event);
    steps.push({ event, from: state, to });
    state = to;
  }
  return { state, steps };
};

const statusOf = (state: RoomLifecycle) =>
  publicRoomState(state)?.status ?? "left";

test("a room that is over stays over", async () => {
  await assertProperty(
    "a room that is over stays over",
    fc.property(
      history,
      fc.oneof(failed, disposed),
      fc.array(laterEvent, { maxLength: 20 }),
      (before, ending, after) => {
        const over = follow([...before, ending]).state;
        expect(isRoomOver(over)).toBe(true);
        for (const { event, from, to } of follow(after, over).steps) {
          expect(isRoomOver(to)).toBe(true);
          expect(["unavailable", "readOnly", "left"]).toContain(statusOf(to));
          // Leaving is the one thing that may still happen to a failed room.
          if (event.type !== "disposed") {
            expect(to).toBe(from);
          }
        }
      },
    ),
  );
});

test("a room takes edits only after an editable grant and a stored seed", async () => {
  await assertProperty(
    "a room takes edits only after an editable grant and a stored seed",
    fc.property(history, (events) => {
      // Kept apart from the state: what the server itself said last.
      let canEdit = false;
      let isSeeded = false;
      for (const { event, from, to } of follow(events).steps) {
        switch (event.type) {
          case "opened":
            isSeeded = event.seedReceipt === "acknowledged";
            break;
          case "authenticated":
            canEdit = event.access === "editable";
            break;
          case "accessRevoked":
            canEdit = false;
            break;
          case "seedAcknowledged":
            isSeeded = true;
            break;
          case "rejoined":
            // An answer to a join; without one it means nothing.
            isSeeded ||= from.phase === "rejoining";
            break;
          case "authenticationFailed":
          case "synced":
          case "connectionLost":
          case "socketClosed":
          case "seedSubmitted":
          case "rejoinRequired":
          case "rejoinFailed":
          case "failed":
          case "disposed":
            break;
          default:
            event satisfies never;
            panic("Unhandled collaboration room event");
        }
        if (["synced", "reconnecting"].includes(statusOf(to))) {
          expect({ canEdit, isSeeded }).toEqual({
            canEdit: true,
            isSeeded: true,
          });
        }
      }
    }),
  );
});

test("a refusal stays shown until the server accepts or the room is over", async () => {
  await assertProperty(
    "a refusal stays shown until the server accepts or the room is over",
    fc.property(history, (events) => {
      for (const { event, from, to } of follow(events).steps) {
        const isRefused = statusOf(from) === "unavailable" && !isRoomOver(from);
        if (isRefused && event.type !== "authenticated" && !isRoomOver(to)) {
          expect(statusOf(to)).toBe("unavailable");
        }
      }
    }),
  );
});

/** What a server that takes the room back says, in the order it says it. */
const recovery: LaterEvent[] = [
  { type: "rejoined" },
  { type: "socketClosed" },
  { type: "authenticated", access: "editable" },
  { type: "synced" },
  { type: "seedAcknowledged" },
];

test("every room that is not over has an event that leads out and can take edits again", async () => {
  await assertProperty(
    "every room that is not over has an event that leads out and can take edits again",
    fc.property(
      opened,
      fc.array(liveEvent, { maxLength: 40 }),
      (first, rest) => {
        for (const { to } of follow([first, ...rest]).steps) {
          if (isRoomOver(to)) {
            return;
          }
          // Failing and leaving end any room, so they do not count as a way out.
          const exits: LaterEvent[] = [...recovery, { type: "connectionLost" }];
          expect(
            exits.some((event) => {
              const next = transitionRoomLifecycle(to, event);
              return next !== to && !isRoomOver(next);
            }),
          ).toBe(true);
          expect(statusOf(follow(recovery, to).state)).toBe("synced");
        }
      },
    ),
  );
});

test("a rejoin ends only once it was granted and its socket closed", async () => {
  await assertProperty(
    "a rejoin ends only once it was granted and its socket closed",
    fc.property(history, (events) => {
      let isGranted = false;
      let isClosed = false;
      for (const { event, from, to } of follow(events).steps) {
        if (from.phase !== "rejoining" && to.phase === "rejoining") {
          isGranted = false;
          isClosed = "socket" in event && event.socket === "closed";
        } else if (from.phase === "rejoining") {
          isGranted ||= event.type === "rejoined";
          isClosed ||= event.type === "socketClosed";
          if (to.phase !== "rejoining" && !isRoomOver(to)) {
            expect({ isClosed, isGranted }).toEqual({
              isClosed: true,
              isGranted: true,
            });
          }
        }
      }
    }),
  );
});

test("a document on screen leaves it only when its room is over", async () => {
  await assertProperty(
    "a document on screen leaves it only when its room is over",
    fc.property(history, (events) => {
      for (const { from, to } of follow(events).steps) {
        const shown = publicRoomState(from)?.room ?? null;
        if (shown !== null && !isRoomOver(to)) {
          expect(publicRoomState(to)?.room).toBe(shown);
        }
      }
    }),
  );
});

const openedRoom: RoomLifecycleEvent = {
  type: "opened",
  contents: "missing",
  room,
  seedReceipt: "acknowledged",
};
const trail = (events: readonly RoomLifecycleEvent[]) =>
  follow(events).steps.map(({ to }) => [to.phase, statusOf(to)]);

test("a refused first connection recovers when a retry is accepted", () => {
  expect(
    trail([
      openedRoom,
      {
        type: "authenticationFailed",
        message: "Access denied",
        socket: "open",
      },
      { type: "connectionLost" },
      { type: "synced" },
      { type: "authenticated", access: "editable" },
    ]),
  ).toEqual([
    ["connecting", "connecting"],
    ["refused", "unavailable"],
    ["refused", "unavailable"],
    ["refused", "unavailable"],
    ["synced", "synced"],
  ]);
});

test("a refused reconnect asks for a new join", () => {
  expect(
    trail([
      openedRoom,
      { type: "authenticated", access: "editable" },
      { type: "synced" },
      { type: "connectionLost" },
      {
        type: "authenticationFailed",
        message: "Access denied",
        socket: "open",
      },
      { type: "rejoined" },
      { type: "socketClosed" },
      { type: "authenticated", access: "readOnly" },
    ]),
  ).toEqual([
    ["connecting", "connecting"],
    ["authenticated", "connecting"],
    ["synced", "synced"],
    ["reconnecting", "reconnecting"],
    ["rejoining", "reconnecting"],
    ["rejoining", "reconnecting"],
    ["reconnecting", "reconnecting"],
    ["reconnecting", "readOnly"],
  ]);
});

test("a join refused for good keeps a document that was shown readable", () => {
  const refused: RoomLifecycleEvent[] = [
    { type: "rejoinRequired", socket: "open" },
    { type: "rejoinFailed", message: "Access denied" },
  ];
  expect(trail([openedRoom, ...refused]).at(-1)).toEqual([
    "ended",
    "unavailable",
  ]);
  expect(
    trail([
      openedRoom,
      { type: "authenticated", access: "editable" },
      { type: "synced" },
      ...refused,
    ]).at(-1),
  ).toEqual(["viewOnly", "readOnly"]);
});
