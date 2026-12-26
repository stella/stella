import { panic } from "better-result";
import { expect, test } from "bun:test";
import fc from "fast-check";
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
  }),
  synced: fc.constant({ type: "synced" }),
  connectionLost: fc.constant({ type: "connectionLost" }),
  accessRevoked: fc.constant({ type: "accessRevoked" }),
  seedSubmitted: fc.constant({ type: "seedSubmitted" }),
  seedAcknowledged: fc.constant({ type: "seedAcknowledged" }),
  rejoinRequired: fc.constant({ type: "rejoinRequired" }),
  rejoinDenied: fc.constant({ type: "rejoinDenied" }),
  rejoinFailed: fc.constant({ type: "rejoinFailed" }),
  rejoined: fc.record({ type: fc.constant("rejoined"), seedReceipt }),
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
  connection: fc.constantFrom("connecting" as const, "synced" as const),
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

test("a room that is over stays over", () => {
  assertProperty(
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
          expect(["unavailable", "left"]).toContain(statusOf(to));
          // Leaving is the one thing that may still happen to a failed room.
          if (event.type !== "disposed") {
            expect(to).toBe(from);
          }
        }
      },
    ),
  );
});

test("a view-only room takes edits only after a grant or a stored seed", () => {
  assertProperty(
    "a view-only room takes edits only after a grant or a stored seed",
    fc.property(history, (events) => {
      // Kept apart from the state: who last granted what.
      let canEdit = false;
      let isSeeded = false;
      for (const { event, from, to } of follow(events).steps) {
        switch (event.type) {
          case "opened":
            canEdit = true;
            isSeeded = event.seedReceipt === "acknowledged";
            break;
          case "authenticated":
            canEdit = event.access === "editable";
            break;
          case "accessRevoked":
          case "rejoinDenied":
            canEdit = false;
            break;
          case "seedAcknowledged":
            isSeeded = true;
            break;
          case "rejoined":
            isSeeded ||= event.seedReceipt === "acknowledged";
            break;
          case "authenticationFailed":
          case "synced":
          case "connectionLost":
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
        const isEditable = ["synced", "reconnecting"].includes(statusOf(to));
        if (isEditable) {
          expect({ canEdit, isSeeded }).toEqual({
            canEdit: true,
            isSeeded: true,
          });
        }
        if (statusOf(from) === "readOnly" && isEditable) {
          expect(["authenticated", "seedAcknowledged", "rejoined"]).toContain(
            event.type,
          );
        }
      }
    }),
  );
});

test("a document on screen leaves it only when its room is over", () => {
  assertProperty(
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

test("a refused first connection recovers when a retry is accepted", () => {
  const refused = follow([
    {
      type: "opened",
      connection: "connecting",
      room,
      seedReceipt: "acknowledged",
    },
    { type: "authenticationFailed", message: "Access denied" },
  ]);
  expect(publicRoomState(refused.state)).toEqual({
    status: "unavailable",
    room: null,
    message: "Access denied",
  });
  const retried = follow(
    [
      { type: "connectionLost" },
      { type: "authenticated", access: "editable" },
      { type: "synced" },
    ],
    refused.state,
  );
  expect(retried.steps.map(({ to }) => statusOf(to))).toEqual([
    "connecting",
    "connecting",
    "synced",
  ]);
});

test("a refused reconnect asks for a new join", () => {
  const { steps } = follow([
    { type: "opened", connection: "synced", room, seedReceipt: "acknowledged" },
    { type: "connectionLost" },
    { type: "authenticationFailed", message: "Access denied" },
    { type: "rejoined", seedReceipt: "acknowledged" },
    { type: "authenticated", access: "readOnly" },
  ]);
  expect(steps.map(({ to }) => [to.phase, statusOf(to)])).toEqual([
    ["synced", "synced"],
    ["reconnecting", "reconnecting"],
    ["rejoining", "reconnecting"],
    ["reconnecting", "reconnecting"],
    ["reconnecting", "readOnly"],
  ]);
});
