import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import type {
  DesktopMatterResolution,
  DesktopTimeEntryMatterCandidate,
} from "@stll/api-contract/desktop-time-entries";
import { assertProperty } from "@stll/property-testing";
import { normalizeUnicode } from "@stll/text-normalize";

import { timedSegments, totalDurationMs } from "../src/activity/activity-logic";
import {
  cleanSharedContext,
  dayLine,
  entriesInDayOrder,
  matchBasis,
  matchBasisFor,
  matchDay,
  recordedElsewhere,
  recordedMatterIds,
  unresolvedMatterIds,
  withoutAppSuffix,
} from "../src/activity/day-review-logic";
import type { DayEntriesRead } from "../src/activity/day-review-logic";
import { EMPTY_MATTER_LEARNING } from "../src/activity/matter-learning";

const ALPHA = {
  id: "a",
  name: "Alpha dispute",
  reference: "A-101",
  color: null,
  clientName: "Common client",
  signals: {
    lastWorkedAt: null,
    newlyAssignedAt: null,
    upcomingDeadline: null,
  },
  billableByDefault: true,
} satisfies DesktopTimeEntryMatterCandidate;
const candidates = [
  ALPHA,
  {
    id: "b",
    name: "Beta dispute",
    reference: "B-202",
    color: null,
    clientName: "Common client",
    signals: {
      lastWorkedAt: null,
      newlyAssignedAt: null,
      upcomingDeadline: null,
    },
    billableByDefault: true,
  },
] satisfies DesktopTimeEntryMatterCandidate[];
const MATTER_IDS = [
  "00000000-0000-4000-8000-000000000001",
  "00000000-0000-4000-8000-000000000002",
  "00000000-0000-4000-8000-000000000003",
] as const;
/** The review runs a day after the fixtures; nothing here is learned. */
const NOW_MS = Date.UTC(2026, 9, 10);
const DAY_START_MS = Date.UTC(2026, 9, 9, 9);
// `Date.UTC` drops a fraction of a second, so 331 s written as minutes and
// back (330.99…) would move by a whole second.
const at = (seconds: number) =>
  new Date(DAY_START_MS + Math.round(seconds * 1000)).toISOString();
const segment = (
  start: number,
  end: number,
  title: string,
  matterId: string | null = null,
) => ({
  appIdentifier: "word",
  appName: "Word",
  start: at(start),
  end: at(end),
  windowTitle: title,
  browserHost: null,
  matterId,
});
const review = (
  segments: ReturnType<typeof segment>[],
  captureDetails = true,
) =>
  matchDay({
    segments: timedSegments(segments),
    candidates,
    resolved: [],
    learning: EMPTY_MATTER_LEARNING,
    nowMs: NOW_MS,
    captureDetails,
    manualAssignments: [],
    draftedEntries: [],
  });

describe("local matter day review", () => {
  test("closed ranges stay recorded without being offered or counted as saved", () => {
    for (const matterId of ["a", null]) {
      const day = matchDay({
        segments: timedSegments([segment(0, 900, "", matterId)]),
        candidates,
        resolved: [],
        learning: EMPTY_MATTER_LEARNING,
        nowMs: NOW_MS,
        captureDetails: false,
        manualAssignments: [],
        draftedEntries: [],
        closedRanges: [
          { start: at(300), end: at(540) },
          { start: at(480), end: at(600) },
        ],
      });
      expect(day.groups.reduce((sum, row) => sum + row.durationMs, 0)).toBe(
        600_000,
      );
      expect(day.segments.every((piece) => !piece.drafted)).toBe(true);
      expect(
        day.segments
          .filter((piece) => piece.unconfirmed)
          .reduce((sum, piece) => sum + piece.endMs - piece.startMs, 0),
      ).toBe(300_000);
      expect(day.groups.flatMap((row) => row.slivers)).toEqual([]);
    }
  });

  test("recorded matter IDs outside the candidate shortlist never become heuristic matches", () => {
    for (const captureDetails of [false, true]) {
      const result = review(
        [segment(0, 60, "A-101", "outside-shortlist")],
        captureDetails,
      );
      expect(result.segments.at(0)?.matterId).toBe("outside-shortlist");
      expect(result.segments.at(0)?.matter).toBeNull();
      expect(result.segments.at(0)?.confidence).toBe("unmatched");
      expect(result.segments.at(0)?.recordedMatter).toBe("unresolved");
    }
  });

  test("a recorded matter off the shortlist matches once resolved, and an inaccessible one is unavailable", () => {
    const outside = {
      ...ALPHA,
      id: "outside",
      name: "Outside matter",
      reference: "O-1",
    };
    const result = matchDay({
      segments: timedSegments([
        segment(0, 30, "A-101", "outside"),
        segment(30, 60, "A-101", "lost"),
      ]),
      candidates,
      resolved: [
        { type: "accessible", matter: outside },
        { type: "inaccessible", id: "lost" },
      ],
      learning: EMPTY_MATTER_LEARNING,
      nowMs: NOW_MS,
      captureDetails: true,
      manualAssignments: [],
      draftedEntries: [],
    });
    expect(
      result.segments.map(({ matter, confidence, recordedMatter }) => [
        matter?.id,
        confidence,
        recordedMatter,
      ]),
    ).toEqual([
      ["outside", "strong", "open"],
      [undefined, "unmatched", "unavailable"],
    ]);
  });

  test("only recorded matter ids no read answered for are asked for, each once", () => {
    const ids = recordedMatterIds({
      segments: [
        { matterId: MATTER_IDS[2] },
        { matterId: null },
        {},
        { matterId: MATTER_IDS[1] },
      ],
      manualAssignments: [
        { start: at(0), end: at(1), matterId: MATTER_IDS[0] },
        { start: at(1), end: at(2), matterId: MATTER_IDS[2] },
        { start: at(2), end: at(3), matterId: "not-a-matter-id" },
      ],
    });
    expect(ids).toEqual([
      MATTER_IDS[2],
      MATTER_IDS[1],
      MATTER_IDS[0],
      "not-a-matter-id",
    ]);
    expect(
      unresolvedMatterIds({
        ids,
        candidates: [{ ...ALPHA, id: MATTER_IDS[0] }],
        resolved: [{ type: "inaccessible", id: MATTER_IDS[1] }],
      }),
    ).toEqual([MATTER_IDS[2]]);
  });

  test("aggregates disconnected segments per matter without adding away time", () => {
    const result = review([
      segment(0, 90, "A-101"),
      segment(90, 240, "B-202"),
      segment(3600, 3690, "A-101"),
    ]);
    expect(
      result.groups.map(({ id, durationMs, workedMinutes }) => ({
        id,
        durationMs,
        workedMinutes,
      })),
    ).toEqual([
      { id: "a", durationMs: 180_000, workedMinutes: 3 },
      { id: "b", durationMs: 150_000, workedMinutes: 2 },
    ]);
    expect(
      result.groups.reduce((sum, group) => sum + group.durationMs, 0),
    ).toBe(330_000);
  });

  test("creating an entry from work no matter claimed changes no other row's minutes", () => {
    const day = [
      segment(0, 160, "B-202"),
      segment(180, 220, "Inbox"),
      segment(240, 400, "A-101"),
      segment(420, 530, "Inbox"),
    ];
    const minutesBy = (
      draftedEntries: { start: string; end: string; entryId: string }[],
    ) =>
      new Map(
        matchDay({
          segments: timedSegments(day),
          candidates,
          resolved: [],
          learning: EMPTY_MATTER_LEARNING,
          nowMs: NOW_MS,
          captureDetails: true,
          manualAssignments: [],
          draftedEntries,
        }).groups.map(({ id, workedMinutes }) => [id, workedMinutes]),
      );
    const before = minutesBy([]);
    const after = minutesBy([
      { start: at(180), end: at(220), entryId: "inbox" },
      { start: at(420), end: at(530), entryId: "inbox" },
    ]);
    expect(after.get("a")).toBe(before.get("a"));
    expect(after.get("b")).toBe(before.get("b"));
    expect(
      [...before.values()].reduce((sum, minutes) => sum + minutes, 0),
    ).toBe(Math.floor(470 / 60));
  });

  test("creating an entry from a later stretch of one piece of work keeps the earlier stretch's minutes", () => {
    const day = [
      segment(0, 150, "Inbox"),
      segment(330, 340, "Inbox"),
      segment(520, 730, "Inbox"),
    ];
    const held = { start: at(330), end: at(340), entryId: "held" };
    const rows = (draftedEntries: (typeof held)[]) =>
      matchDay({
        segments: timedSegments(day),
        candidates,
        resolved: [],
        learning: EMPTY_MATTER_LEARNING,
        nowMs: NOW_MS,
        captureDetails: true,
        manualAssignments: [],
        draftedEntries,
      }).groups.map(({ durationMs, workedMinutes }) => [
        durationMs,
        workedMinutes,
      ]);
    const before = rows([held]);
    const later = before.find(([durationMs]) => durationMs === 210_000);
    const earlier =
      before.find(([durationMs]) => durationMs === 150_000) ??
      panic("The earlier stretch is a row");
    expect(
      rows([held, { start: at(520), end: at(730), entryId: "later" }]),
    ).toEqual([earlier]);
    expect((later?.[1] ?? 0) + (earlier[1] ?? 0)).toBeLessThanOrEqual(
      Math.floor(370 / 60),
    );
  });

  test("a matter recorded under two minutes is a brief touch, not a suggestion", () => {
    const result = review([segment(0, 70, "A-101"), segment(70, 300, "B-202")]);
    expect(
      result.groups.map(({ id, workedMinutes }) => [id, workedMinutes]),
    ).toEqual([["b", 4]]);
    expect(
      result.briefTouches.map(({ id, durationMs, workedMinutes }) => [
        id,
        durationMs,
        workedMinutes,
      ]),
    ).toEqual([["a", 70_000, 1]]);
  });

  test("unclaimed time between two stretches of one matter is offered, never counted", () => {
    const result = review([
      segment(0, 120, "A-101"),
      segment(120, 170, "Inbox"),
      segment(170, 300, "A-101"),
    ]);
    const alpha = result.groups.find(({ id }) => id === "a");
    expect(alpha?.durationMs).toBe(250_000);
    expect(alpha?.slivers.map(({ startMs, endMs }) => endMs - startMs)).toEqual(
      [50_000],
    );
  });

  test("another matter's time, or time recorded with a matter not offered, is never a sliver", () => {
    for (const between of [
      segment(120, 170, "B-202"),
      segment(120, 170, "Inbox", "outside-shortlist"),
    ]) {
      const result = review([
        segment(0, 120, "A-101"),
        between,
        segment(170, 300, "A-101"),
      ]);
      expect(result.groups.find(({ id }) => id === "a")?.slivers).toEqual([]);
    }
  });

  test("unclaimed time of two minutes or more is no sliver", () => {
    const result = review([
      segment(0, 120, "A-101"),
      segment(120, 240, "Inbox"),
      segment(240, 360, "A-101"),
    ]);
    expect(result.groups.find(({ id }) => id === "a")?.slivers).toEqual([]);
  });

  test("taking slivers in after another matter's entry never claims more than was recorded", () => {
    const segments = timedSegments([
      segment(0, 156, "A-101"),
      segment(156, 234, "B-202"),
      segment(234, 240, "Inbox"),
      segment(240, 318, "B-202"),
    ]);
    type Options = Parameters<typeof matchDay>[0];
    const day = (
      manualAssignments: Options["manualAssignments"],
      draftedEntries: Options["draftedEntries"],
    ) =>
      matchDay({
        segments,
        candidates,
        resolved: [],
        learning: EMPTY_MATTER_LEARNING,
        nowMs: NOW_MS,
        captureDetails: true,
        manualAssignments,
        draftedEntries,
      });
    const alpha =
      day([], []).groups.find(({ id }) => id === "a") ??
      panic("Alpha is suggested");
    // Alpha's entry is created first, at the minutes it then claimed.
    const created = alpha.ranges.map((range) => ({
      ...range,
      entryId: "alpha-entry",
    }));
    const beta = day([], created).groups.find(({ id }) => id === "b");
    const included = (beta?.slivers ?? []).map(({ startMs, endMs }) => ({
      start: new Date(startMs).toISOString(),
      end: new Date(endMs).toISOString(),
      matterId: "b",
    }));
    const after = day(included, created);
    const matterMs = after.segments
      .filter(({ matter }) => matter !== null)
      .reduce((sum, { endMs, startMs }) => sum + endMs - startMs, 0);
    const suggestedMinutes = after.groups.reduce(
      (sum, { workedMinutes }) => sum + workedMinutes,
      0,
    );
    expect(
      (alpha.workedMinutes + suggestedMinutes) * 60_000,
    ).toBeLessThanOrEqual(matterMs);
  });

  test("an entry's rest under a minute is no brief touch; a minute or more adds rounded down", () => {
    const touches = (end: number) =>
      matchDay({
        segments: timedSegments([
          segment(0, end, "A-101"),
          segment(end, end + 300, "B-202"),
        ]),
        candidates,
        resolved: [],
        learning: EMPTY_MATTER_LEARNING,
        nowMs: NOW_MS,
        captureDetails: true,
        manualAssignments: [],
        draftedEntries: [{ start: at(0), end: at(120), entryId: "alpha" }],
      }).briefTouches.map(({ id, workedMinutes }) => [id, workedMinutes]);
    expect(touches(125)).toEqual([]);
    expect(touches(200)).toEqual([["a", 1]]);
  });

  test("session identity outranks tokens, and metadata only matches after consent", () => {
    const segments = [segment(0, 30, "B-202", "a"), segment(30, 60, "B-202")];
    expect(
      review(segments).segments.map(({ matter, confidence }) => [
        matter?.id,
        confidence,
      ]),
    ).toEqual([
      ["a", "strong"],
      ["b", "likely"],
    ]);
    const withoutConsent = review(segments, false);
    expect(withoutConsent.segments.map(({ matter }) => matter?.id)).toEqual([
      "a",
      undefined,
    ]);
    expect(
      withoutConsent.groups.every(
        ({ evidence, apps }) =>
          evidence.length === 0 &&
          apps.length === 1 &&
          apps.at(0)?.name === "Word",
      ),
    ).toBe(true);
  });
  test("token boundaries, Unicode normalization and shared clients do not invent matches", () => {
    for (const title of ["XA-1010", "Common client", "unrelated"]) {
      const result = review([segment(0, 30, title)]);
      expect(result.segments.at(0)?.matter).toBeNull();
      expect(
        [...result.groups, ...result.briefTouches].every(
          ({ matter }) => matter === null,
        ),
      ).toBe(true);
    }
    expect(
      review([segment(0, 30, "Ａ－１０１")]).segments.at(0)?.matter?.id,
    ).toBe("a");
    const { groups, briefTouches } = review([segment(0, 30, "B-202")]);
    const reversed = matchDay({
      segments: timedSegments([segment(0, 30, "B-202")]),
      candidates: candidates.toReversed(),
      resolved: [],
      learning: EMPTY_MATTER_LEARNING,
      nowMs: NOW_MS,
      captureDetails: true,
      manualAssignments: [],
      draftedEntries: [],
    });
    expect(groups).toEqual(reversed.groups);
    expect(briefTouches).toEqual(reversed.briefTouches);
  });
  test("a client's name matches alone, a word of the matter's name only beside a second one, and ambiguity stays unresolved", () => {
    const matters = candidates.map((candidate) => ({
      ...candidate,
      name:
        candidate.id === "a"
          ? "Riverside lease renewal"
          : "Meadow lease review",
      clientName:
        candidate.id === "a" ? "Northbank tenants" : "Southbank tenants",
    }));
    const cases = [
      { title: "Riverside Lease v3.docx", expected: "a" },
      { title: "Re Riverside renewal – break clause comments", expected: "a" },
      { title: "Northbank draft reply", expected: "a" },
      { title: "Ｒｉｖｅｒｓｉｄｅ ｌｅａｓｅ draft", expected: "a" },
      // One word of a matter's name may be an ordinary one: not enough alone.
      { title: "Re Riverside – break clause comments", expected: undefined },
      { title: "Ｒｉｖｅｒｓｉｄｅ draft", expected: undefined },
      { title: "Lease tenants Re", expected: undefined },
      { title: "Riverside Meadow draft", expected: undefined },
      // A lone word of one matter's name never blocks the client's name of
      // another, which names it alone.
      { title: "Riverside Southbank correspondence", expected: "b" },
      { title: "RiversideX Northbanker", expected: undefined },
      { title: "101 unrelated", expected: undefined },
    ];
    for (const ordered of [matters, matters.toReversed()]) {
      for (const { title, expected } of cases) {
        const result = matchDay({
          segments: timedSegments([segment(0, 30, title)]),
          candidates: ordered,
          resolved: [],
          learning: EMPTY_MATTER_LEARNING,
          nowMs: NOW_MS,
          captureDetails: true,
          manualAssignments: [],
          draftedEntries: [],
        });
        expect(result.segments.at(0)?.matter?.id, title).toBe(expected);
      }
      const strong = matchDay({
        segments: timedSegments([
          segment(0, 30, "Riverside Meadow Northbank Southbank", "b"),
        ]),
        candidates: ordered,
        resolved: [],
        learning: EMPTY_MATTER_LEARNING,
        nowMs: NOW_MS,
        captureDetails: true,
        manualAssignments: [],
        draftedEntries: [],
      });
      expect(strong.segments.at(0)?.matter?.id).toBe("b");
      expect(strong.segments.at(0)?.confidence).toBe("strong");
    }
  });
  test("a name match says which words it rests on, and a group is as sure as most of its time", () => {
    const matters = candidates.map((candidate) => ({
      ...candidate,
      name: candidate.id === "a" ? "Share purchase" : "Office lease",
      clientName: candidate.id === "a" ? "Northbank" : "Southbank",
    }));
    const day = (segments: ReturnType<typeof segment>[]) =>
      matchDay({
        segments: timedSegments(segments),
        candidates: matters,
        resolved: [],
        learning: EMPTY_MATTER_LEARNING,
        nowMs: NOW_MS,
        captureDetails: true,
        manualAssignments: [],
        draftedEntries: [],
      });
    // "purchase" alone could be any purchase agreement.
    expect(
      day([segment(0, 60, "Purchase agreement.docx")]).segments.at(0)?.matter,
    ).toBeNull();
    const named = day([segment(0, 60, "Northbank share purchase.docx")]);
    expect(named.segments.at(0)?.reason).toEqual({
      type: "name",
      // As the matter spells them.
      tokens: ["Northbank", "Share", "purchase"],
    });
    // A minute opened from the matter does not make an hour matched by its
    // words as sure as itself.
    const mixed = day([
      segment(0, 60, "A-101 notes", "a"),
      segment(60, 3660, "Northbank share purchase.docx"),
    ]);
    const group = mixed.groups.find(({ matter }) => matter?.id === "a");
    expect(group?.confidence).toBe("likely");
    expect(group?.reason.type).toBe("name");
    expect(
      matchBasis(group?.segments ?? []).map(({ reason, durationMs }) => [
        reason.type,
        durationMs,
      ]),
    ).toEqual([
      ["name", 3_600_000],
      ["session", 60_000],
    ]);
  });

  test("a client two matters share names neither, and a name's words in another order are one way", () => {
    // Either matter may carry a signal: shared words name neither all the
    // same, so a signal never picks one for them.
    const signalled = (id: string) =>
      candidates.map((candidate) => ({
        ...candidate,
        signals: {
          ...candidate.signals,
          lastWorkedAt: candidate.id === id ? "2026-10-01T00:00:00.000Z" : null,
        },
      }));
    const shared = signalled("b").map((candidate) => ({
      ...candidate,
      name: candidate.id === "a" ? "Halden lease" : "Beta sale",
      clientName: "Halden Logistics",
    }));
    const matched = (title: string) =>
      matchDay({
        segments: timedSegments([segment(0, 30, title)]),
        candidates: shared,
        resolved: [],
        learning: EMPTY_MATTER_LEARNING,
        nowMs: NOW_MS,
        captureDetails: true,
        manualAssignments: [],
        draftedEntries: [],
      }).segments.at(0)?.matter?.id;
    // "Halden" is also the shared client's word: with "Logistics" it names the
    // client, not one of its matters.
    expect(matched("Halden Logistics board pack")).toBeUndefined();
    expect(matched("Halden lease draft")).toBe("a");
    // One matter's name holding another's client: the words name both, so
    // neither, whichever carries a signal and whatever the order.
    for (const id of ["a", "b"]) {
      const crossed = signalled(id).map((candidate) => ({
        ...candidate,
        name: candidate.id === "a" ? "Northbank lease" : "Office lease",
        clientName: candidate.id === "a" ? "Alpha holdings" : "Northbank",
      }));
      for (const ordered of [crossed, crossed.toReversed()]) {
        for (const title of ["Northbank lease v2", "Northbank draft"]) {
          expect(
            matchDay({
              segments: timedSegments([segment(0, 30, title)]),
              candidates: ordered,
              resolved: [],
              learning: EMPTY_MATTER_LEARNING,
              nowMs: NOW_MS,
              captureDetails: true,
              manualAssignments: [],
              draftedEntries: [],
            }).segments.at(0)?.matter,
            title,
          ).toBeNull();
        }
      }
    }

    const matters = candidates.map((candidate) => ({
      ...candidate,
      // Decomposed accents, as a macOS file name keeps them.
      name:
        candidate.id === "a"
          ? "Dvor\u030ca\u0301k share purchase"
          : "Office lease",
      clientName: candidate.id === "a" ? "Northbank" : "Southbank",
    }));
    const day = matchDay({
      segments: timedSegments([
        segment(0, 600, "Northbank share purchase.docx"),
        segment(600, 1200, "Share purchase - Northbank.pdf"),
        segment(1200, 1800, "Dvořák purchase notes"),
      ]),
      candidates: matters,
      resolved: [],
      learning: EMPTY_MATTER_LEARNING,
      nowMs: NOW_MS,
      captureDetails: true,
      manualAssignments: [],
      draftedEntries: [],
    });
    expect(day.segments.at(2)?.reason).toEqual({
      type: "name",
      tokens: [normalizeUnicode("Dvořák", "NFC"), "purchase"],
    });
    const bases = matchBasis(day.segments).map(({ reason, durationMs }) => [
      reason.type === "name" ? reason.tokens : reason.type,
      durationMs,
    ]);
    expect(bases).toEqual([
      // The same three words, seen in two orders: one way, twenty minutes.
      [["Northbank", "share", "purchase"], 1_200_000],
      [[normalizeUnicode("Dvořák", "NFC"), "purchase"], 600_000],
    ]);
    // The earliest segment speaks for a way, whatever order they come in.
    expect(matchBasis(day.segments.toReversed()).at(0)?.reason).toEqual(
      day.segments.at(0)?.reason,
    );
    // Equal time and confidence: the way seen first leads, in any order.
    const even = day.segments.slice(1);
    expect(matchBasis(even).map(({ reason }) => reason)).toEqual(
      matchBasis(even.toReversed()).map(({ reason }) => reason),
    );
    expect(matchBasis(even).at(0)?.reason).toEqual(day.segments.at(1)?.reason);
  });

  test("a member's own minute keeps a short group out of brief touches, and a matter's reasons are its own time's", () => {
    const result = matchDay({
      segments: timedSegments([
        segment(0, 30, "Untitled"),
        segment(30, 75, "A-101 notes", "a"),
        segment(75, 145, "B-202 notes", "b"),
      ]),
      candidates,
      resolved: [],
      learning: EMPTY_MATTER_LEARNING,
      nowMs: NOW_MS,
      captureDetails: true,
      manualAssignments: [{ start: at(0), end: at(30), matterId: "a" }],
      draftedEntries: [],
    });
    const group =
      result.groups.find(({ matter }) => matter?.id === "a") ??
      panic("Expected the matter's group");
    // Most of the group's 75 seconds came another way, yet the member put
    // part of it on the matter: never a brief touch, unlike B's 70.
    expect(group.confidence).not.toBe("manual");
    expect(result.briefTouches.map(({ matter }) => matter?.id)).toEqual(["b"]);
    // B's 70 seconds came the same way as A's 45, and are B's alone.
    expect(
      matchBasisFor("a", result.segments).map(({ confidence, durationMs }) => [
        confidence,
        durationMs,
      ]),
    ).toEqual([
      [group.confidence, 45_000],
      ["manual", 30_000],
    ]);
    expect(matchBasisFor(null, result.segments)).toEqual([]);
  });

  test("manual and receipt boundaries partition duration exactly, and drafts exclude only their ranges", () => {
    for (let boundary = 1; boundary < 60; boundary++) {
      const original = timedSegments([segment(0, 60, "A-101")]);
      const result = matchDay({
        segments: original,
        candidates,
        resolved: [],
        learning: EMPTY_MATTER_LEARNING,
        nowMs: NOW_MS,
        captureDetails: true,
        manualAssignments: [
          { start: at(boundary), end: at(60), matterId: "b" },
        ],
        draftedEntries: [{ start: at(0), end: at(boundary), entryId: "entry" }],
      });
      expect(totalDurationMs(result.segments)).toBe(totalDurationMs(original));
      expect(result.groups).toHaveLength(1);
      expect(result.groups.at(0)?.matter?.id).toBe("b");
      expect(result.groups.at(0)?.durationMs).toBe((60 - boundary) * 1000);
      expect(result.segments.at(0)?.drafted).toBe(true);
    }
  });
  test("latest manual assignment wins and unavailable matters remain unmatched", () => {
    const result = matchDay({
      segments: timedSegments([segment(0, 60, "A-101", "a")]),
      candidates,
      resolved: [{ type: "inaccessible", id: "removed" }],
      learning: EMPTY_MATTER_LEARNING,
      nowMs: NOW_MS,
      captureDetails: true,
      manualAssignments: [
        { start: at(0), end: at(60), matterId: "b" },
        { start: at(10), end: at(20), matterId: "removed" },
      ],
      draftedEntries: [],
    });
    expect(
      result.segments.map(({ matter, recordedMatter }) => [
        matter?.id,
        recordedMatter,
      ]),
    ).toEqual([
      ["b", "open"],
      [undefined, "unavailable"],
      ["b", "open"],
    ]);
  });

  test("no suggestion ever names a matter outside the accessible set of the same read", async () => {
    const pool = ["a", "b", "c", "d", "e"].map((id, index) => ({
      ...ALPHA,
      id,
      name: `${id.toUpperCase()}lpha matter ${String(index)}`,
      reference: `${id.toUpperCase()}-${String(index)}0${String(index)}`,
      clientName: `Client ${id}`,
    }));
    /** Where each pooled matter stands in one read. */
    const standing = fc.constantFrom(
      "shortlisted",
      "resolved",
      "inaccessible",
      "unanswered",
    );
    const pooledId = fc.constantFrom(...pool.map(({ id }) => id), "unknown");
    const windowTitle = fc
      .array(
        fc.oneof(
          fc.constantFrom(
            ...pool.flatMap(({ name, reference, clientName }) => [
              name,
              reference,
              clientName,
            ]),
          ),
          fc.constantFrom("draft", "notes", "Re:"),
        ),
        { maxLength: 3 },
      )
      .map((parts) => parts.join(" "));
    const recorded = fc.record({
      start: fc.integer({ min: 0, max: 50 }),
      length: fc.integer({ min: 1, max: 10 }),
      matterId: fc.option(pooledId, { nil: null }),
      title: windowTitle,
    });
    await assertProperty(
      "no suggestion ever names a matter outside the accessible set of the same read",
      fc.property(
        fc.array(standing, { minLength: pool.length, maxLength: pool.length }),
        fc.array(recorded, { maxLength: 8 }),
        fc.array(
          fc.record({
            start: fc.integer({ min: 0, max: 50 }),
            length: fc.integer({ min: 1, max: 20 }),
            matterId: pooledId,
          }),
          { maxLength: 3 },
        ),
        fc.boolean(),
        (standings, recordedSegments, assignments, captureDetails) => {
          const shortlist = pool.filter(
            (_, index) => standings[index] === "shortlisted",
          );
          const resolved = pool.flatMap(
            (matter, index): DesktopMatterResolution[] => {
              const matterStanding = standings.at(index) ?? "unanswered";
              switch (matterStanding) {
                case "resolved":
                  return [{ type: "accessible", matter }];
                case "inaccessible":
                  return [{ type: "inaccessible", id: matter.id }];
                case "shortlisted":
                case "unanswered":
                  return [];
                default:
                  matterStanding satisfies never;
                  return [];
              }
            },
          );
          const open = new Map(
            [
              ...shortlist,
              ...resolved.flatMap((resolution) =>
                resolution.type === "accessible" ? [resolution.matter] : [],
              ),
            ].map((matter) => [matter.id, matter]),
          );
          const result = matchDay({
            segments: timedSegments(
              recordedSegments.map(({ start, length, matterId, title }) =>
                segment(start, start + length, title, matterId),
              ),
            ),
            candidates: shortlist,
            resolved,
            learning: EMPTY_MATTER_LEARNING,
            nowMs: NOW_MS,
            captureDetails,
            manualAssignments: assignments.map(
              ({ start, length, matterId }) => ({
                start: at(start),
                end: at(start + length),
                matterId,
              }),
            ),
            draftedEntries: [],
          });
          for (const { matter, recordedMatter } of [
            ...result.segments,
            ...result.groups.map((group) => ({
              matter: group.matter,
              recordedMatter: "none",
            })),
          ]) {
            if (matter !== null) {
              expect(open.get(matter.id)).toBe(matter);
            }
            if (recordedMatter === "unavailable") {
              expect(matter).toBeNull();
            }
          }
        },
      ),
    );
  });
});

/** The distinct own parts of `titles`, in order. */
const withoutSharedContext = (titles: readonly string[]) => {
  const cleaned = cleanSharedContext(titles);
  return [...new Set(titles.map((title) => cleaned.get(title) ?? title))];
};

describe("window title evidence", () => {
  test("drops a label that several titles share", () => {
    expect(
      withoutSharedContext([
        "home",
        "host: notes",
        "host: Local tooling",
        "host: stella",
        "Stella",
      ]),
    ).toEqual(["home", "notes", "Local tooling", "stella", "Stella"]);
    expect(
      withoutSharedContext(["build: release notes", "Smlouva o dílo.docx"]),
    ).toEqual(["build: release notes", "Smlouva o dílo.docx"]);
    expect(
      withoutSharedContext(["a: stella", "a: stella 2", "stella"]),
    ).toEqual(["stella", "stella 2"]);
    expect(
      withoutSharedContext([
        "Pull requests · stella/stella",
        "Merge queue · stella/stella",
        "Notifications",
        "Smlouva - návrh",
      ]),
    ).toEqual([
      "Pull requests",
      "Merge queue",
      "Notifications",
      "Smlouva - návrh",
    ]);
    expect(
      withoutSharedContext([
        "Pull requests · my-site.com",
        "Merge queue · my-site.com",
      ]),
    ).toEqual(["Pull requests", "Merge queue"]);
  });

  test("drops the browser and profile a title ends with", () => {
    expect(
      withoutAppSuffix(
        "Pull requests · stella/stella - Google Chrome – Kancelář (Osobní)",
        "Google Chrome",
      ),
    ).toEqual("Pull requests · stella/stella");
    expect(withoutAppSuffix("Inbox — Firefox", "Firefox")).toEqual("Inbox");
    expect(
      withoutAppSuffix("Google Chrome - Wikipedia", "Google Chrome"),
    ).toEqual("Google Chrome - Wikipedia");
    expect(
      withoutAppSuffix("Notes - Google Chromebook", "Google Chrome"),
    ).toEqual("Notes - Google Chromebook");
    expect(
      withoutAppSuffix(
        "Notes - Google Chromebook - Google Chrome",
        "Google Chrome",
      ),
    ).toEqual("Notes - Google Chromebook");
  });

  test("lists each app's own titles, the longest-used first", () => {
    const window = (
      start: number,
      end: number,
      [appIdentifier, appName]: readonly [string, string],
      windowTitle: string,
    ) => ({
      appIdentifier,
      appName,
      // Minutes, so the matter's day is long enough to suggest.
      start: at(start * 60),
      end: at(end * 60),
      windowTitle,
      matterId: "a",
    });
    const terminal = ["ghostty", "Ghostty"] as const;
    const chrome = ["chrome", "Google Chrome"] as const;
    const group = matchDay({
      segments: timedSegments([
        window(0, 10, terminal, "host: notes"),
        window(10, 40, terminal, "host: stella"),
        window(40, 50, chrome, "Merge queue - Google Chrome - Work"),
        window(50, 55, chrome, "Google Chrome"),
      ]),
      candidates,
      resolved: [],
      learning: EMPTY_MATTER_LEARNING,
      nowMs: NOW_MS,
      captureDetails: true,
      manualAssignments: [],
      draftedEntries: [],
    }).groups.find(({ matter }) => matter?.id === "a");
    expect(group?.evidence).toEqual([
      {
        identifier: "ghostty",
        name: "Ghostty",
        details: [
          { title: "stella", durationMs: 30 * 60_000, matter: ALPHA },
          { title: "notes", durationMs: 10 * 60_000, matter: ALPHA },
        ],
      },
      {
        identifier: "chrome",
        name: "Google Chrome",
        details: [
          { title: "Merge queue", durationMs: 10 * 60_000, matter: ALPHA },
        ],
      },
    ]);
  });
});

describe("time recorded elsewhere on a suggestion's matter", () => {
  const drafted = (entryId: string) => ({
    start: at(0),
    end: at(60),
    entryId,
  });
  const entry = (
    id: string,
    matterId: string,
    durationMinutes: number,
    splitFrom: string | null = null,
  ) => ({
    id,
    matterId,
    matterName: `Matter ${matterId}`,
    matterReference: "A/1",
    narrative: "Reviewed the draft",
    durationMinutes,
    billedMinutes: durationMinutes,
    splitFrom,
  });

  test("the day's entries read as the calendar does: this computer's by their time, then the rest as made", () => {
    // Made in this order, the afternoon one first, as matter names would
    // also have sorted them.
    const entries = [
      entry("afternoon", "a", 30),
      entry("web", "b", 15),
      entry("morning-part", "c", 20, "morning"),
      entry("laptop", "a", 45),
      entry("midday", "b", 10),
    ];
    const draftedEntries = [
      { start: at(240), end: at(270), entryId: "afternoon" },
      { start: at(120), end: at(130), entryId: "midday" },
      // Two drafted ranges: the entry starts at the earlier one.
      { start: at(90), end: at(100), entryId: "morning" },
      { start: at(0), end: at(20), entryId: "morning" },
    ];
    expect(
      entriesInDayOrder(entries, draftedEntries).map(({ id }) => id),
    ).toEqual(["morning-part", "midday", "afternoon", "web", "laptop"]);
    // Nothing drafted here: the order they were made, untouched.
    expect(entriesInDayOrder(entries, []).map(({ id }) => id)).toEqual(
      entries.map(({ id }) => id),
    );
  });

  test("an entry this computer created stays its own once split on the web, and a split entry from elsewhere still counts", () => {
    expect(
      recordedElsewhere({
        dayEntries: {
          type: "ready",
          entries: [
            entry("mine-part-1", "a", 20, "mine"),
            entry("mine-part-2", "a", 10, "mine"),
            entry("web-part", "a", 15, "web"),
          ],
        },
        draftedEntries: [drafted("mine")],
        matterId: "a",
      }),
    ).toEqual({ type: "recorded", minutes: 15 });
  });

  test("counts the matter's entries this computer did not create", () => {
    expect(
      recordedElsewhere({
        dayEntries: {
          type: "ready",
          entries: [
            entry("mine", "a", 30),
            entry("laptop", "a", 60),
            entry("web", "a", 30),
            entry("other-matter", "b", 45),
          ],
        },
        draftedEntries: [drafted("mine")],
        matterId: "a",
      }),
    ).toEqual({ type: "recorded", minutes: 90 });
  });

  test("says nothing when only this computer recorded the matter, and warns of a day it could not read", () => {
    const ready = {
      type: "ready",
      entries: [entry("mine", "a", 30)],
    } satisfies DayEntriesRead;
    expect(
      recordedElsewhere({
        dayEntries: ready,
        draftedEntries: [drafted("mine")],
        matterId: "a",
      }),
    ).toEqual({ type: "none" });
    expect(
      recordedElsewhere({
        dayEntries: ready,
        draftedEntries: [],
        matterId: null,
      }),
    ).toEqual({ type: "none" });
    expect(
      recordedElsewhere({
        dayEntries: { type: "loading" },
        draftedEntries: [],
        matterId: "a",
      }),
    ).toEqual({ type: "none" });
    expect(
      recordedElsewhere({
        dayEntries: { type: "failed" },
        draftedEntries: [],
        matterId: "a",
      }),
    ).toEqual({ type: "unknown" });
  });

  test("this computer's own entries never add to the warning", async () => {
    await assertProperty(
      "this computer's own entries never add to the warning",
      fc.property(
        fc.uniqueArray(
          fc.record({
            id: fc.uuid(),
            matterId: fc.constantFrom("a", "b"),
            durationMinutes: fc.integer({ min: 0, max: 1440 }),
            ownedHere: fc.boolean(),
          }),
          { maxLength: 20, selector: ({ id }) => id },
        ),
        (rows) => {
          const status = recordedElsewhere({
            dayEntries: {
              type: "ready",
              entries: rows.map(({ id, matterId, durationMinutes }) =>
                entry(id, matterId, durationMinutes),
              ),
            },
            draftedEntries: rows
              .filter(({ ownedHere }) => ownedHere)
              .map(({ id }) => drafted(id)),
            matterId: "a",
          });
          const elsewhere = rows
            .filter(({ matterId, ownedHere }) => matterId === "a" && !ownedHere)
            .reduce((sum, { durationMinutes }) => sum + durationMinutes, 0);
          expect(status).toEqual(
            elsewhere > 0
              ? { type: "recorded", minutes: elsewhere }
              : { type: "none" },
          );
        },
      ),
    );
  });
});

describe("work no matter claimed, as pieces of work", () => {
  const MINUTE = 60;
  const piece = (
    start: number,
    end: number,
    fields: {
      document?: string | null;
      windowTitle?: string | null;
      call?: boolean;
      matterId?: string | null;
    },
  ) => ({
    appIdentifier: "word",
    appName: "Word",
    start: at(start * MINUTE),
    end: at(end * MINUTE),
    windowTitle: fields.windowTitle ?? null,
    document: fields.document ?? null,
    call: fields.call ?? false,
    browserHost: null,
    matterId: fields.matterId ?? null,
  });
  const reviewPieces = (pieces: ReturnType<typeof piece>[]) =>
    matchDay({
      segments: timedSegments(pieces),
      candidates,
      resolved: [],
      learning: EMPTY_MATTER_LEARNING,
      nowMs: NOW_MS,
      captureDetails: true,
      manualAssignments: [],
      draftedEntries: [],
    });

  test("one document's stretches a few minutes apart are one session; another document is its own", () => {
    const result = reviewPieces([
      piece(0, 10, { document: "/m/Lease.docx" }),
      piece(10, 13, { document: "/m/Brief.docx" }),
      piece(13, 20, { document: "/m/Lease.docx" }),
      piece(40, 50, { document: "/m/Lease.docx" }),
    ]);
    const sessions = result.groups.filter(({ matter }) => matter === null);
    expect(
      sessions.map(({ session, durationMs }) => [
        session?.title,
        durationMs / 60_000,
      ]),
    ).toEqual([
      ["Lease.docx", 17],
      ["Lease.docx", 10],
      ["Brief.docx", 3],
    ]);
  });

  test("two documents of one name in different folders are two sessions, each under its name", () => {
    const result = reviewPieces([
      piece(0, 10, { document: "/client-a/Notes.docx" }),
      piece(12, 20, { document: "/client-b/Notes.docx" }),
    ]);
    const sessions = result.groups.filter(({ matter }) => matter === null);
    expect(
      sessions.map(({ session, segments }) => [
        session?.title,
        [...new Set(segments.map(({ document }) => document))],
      ]),
    ).toEqual([
      ["Notes.docx", ["/client-a/Notes.docx"]],
      ["Notes.docx", ["/client-b/Notes.docx"]],
    ]);
  });

  test("a call is named a call, and work too brief to review alone waits as short", () => {
    const result = reviewPieces([
      piece(0, 30, { call: true, windowTitle: "Weekly sync" }),
      piece(30, 31, { windowTitle: "Inbox" }),
    ]);
    expect(result.groups.map(({ session }) => session?.kind)).toEqual(["call"]);
    expect(result.briefSessions.map(({ session }) => session?.title)).toEqual([
      "Inbox",
    ]);
  });

  test("short work claims the whole minutes it adds to the day: a glance's seconds count toward the next piece", () => {
    const result = reviewPieces([
      piece(0, 30, { call: true, windowTitle: "Weekly sync" }),
      piece(30, 30.5, { windowTitle: "Inbox" }),
      piece(31, 32.5, { windowTitle: "Calendar" }),
    ]);
    expect(
      result.briefSessions.map(({ session, workedMinutes }) => [
        session?.title,
        workedMinutes,
      ]),
    ).toEqual([
      ["Calendar", 2],
      ["Inbox", 0],
    ]);
  });

  test("short pieces of work claim the day's whole minutes together, not each rounded down", () => {
    // Ten pieces of 2 min 59 s, each its own window: 29 min 50 s in all.
    const pieces = Array.from({ length: 10 }, (_, index) =>
      piece(index * 10, index * 10 + 179 / 60, {
        windowTitle: `Window ${String(index)}`,
      }),
    );
    const result = reviewPieces(pieces);
    expect(
      result.groups.reduce((sum, { workedMinutes }) => sum + workedMinutes, 0),
    ).toBe(29);
  });

  test("the day's rows claim its recorded minutes once: matched or not, brief or not", async () => {
    const stretch = fc.record({
      gap: fc.integer({ min: 0, max: 400 }),
      seconds: fc.integer({ min: 1, max: 900 }),
      kind: fc.constantFrom("window", "matter", "app"),
      which: fc.integer({ min: 0, max: 2 }),
    });
    await assertProperty(
      "the day's rows claim its recorded minutes once: matched or not, brief or not",
      fc.property(fc.array(stretch, { maxLength: 30 }), (stretches) => {
        let second = 0;
        const pieces = stretches.map(({ gap, seconds, kind, which }) => {
          const start = second + gap;
          second = start + seconds;
          return piece(start / 60, second / 60, {
            windowTitle: kind === "window" ? `Window ${which}` : null,
            matterId:
              kind === "matter" ? (["a", "b"][which % 2] ?? null) : null,
          });
        });
        const result = reviewPieces(pieces);
        const claimed = [
          ...result.groups,
          ...result.briefSessions,
          ...result.briefTouches,
        ].reduce((sum, { workedMinutes }) => sum + workedMinutes, 0);
        const recordedSeconds = stretches.reduce(
          (sum, { seconds }) => sum + seconds,
          0,
        );
        expect(claimed).toBe(Math.floor(recordedSeconds / 60));
      }),
      {
        examples: [
          [
            [
              { gap: 0, seconds: 331, kind: "window", which: 0 },
              { gap: 120, seconds: 593, kind: "window", which: 0 },
              { gap: 74, seconds: 340, kind: "window", which: 0 },
              { gap: 294, seconds: 882, kind: "window", which: 0 },
              { gap: 198, seconds: 875, kind: "window", which: 0 },
              { gap: 138, seconds: 656, kind: "window", which: 0 },
              { gap: 0, seconds: 821, kind: "window", which: 0 },
              { gap: 0, seconds: 1, kind: "window", which: 0 },
            ],
          ],
        ],
      },
    );
  });

  test("no recorded work is ever dropped: each stretch is in exactly one row", async () => {
    const stretch = fc.record({
      gap: fc.integer({ min: 0, max: 8 }),
      length: fc.integer({ min: 1, max: 25 }),
      kind: fc.constantFrom("document", "window", "call", "matter", "app"),
      which: fc.integer({ min: 0, max: 2 }),
    });
    await assertProperty(
      "no recorded work is ever dropped: each stretch is in exactly one row",
      fc.property(fc.array(stretch, { maxLength: 30 }), (stretches) => {
        let minute = 0;
        const pieces = stretches.map(({ gap, length, kind, which }) => {
          const start = minute + gap;
          minute = start + length;
          return piece(start, minute, {
            document: kind === "document" ? `/m/File ${which}` : null,
            windowTitle: kind === "window" ? `Window ${which}` : null,
            call: kind === "call",
            matterId:
              kind === "matter" ? (["a", "b"][which % 2] ?? null) : null,
          });
        });
        const result = reviewPieces(pieces);
        const placed = [
          ...result.groups,
          ...result.briefSessions,
          ...result.briefTouches,
        ].flatMap(({ segments }) =>
          segments
            .filter(({ drafted }) => !drafted)
            .map(({ startMs }) => startMs),
        );
        const recorded = result.segments
          .filter(({ drafted }) => !drafted)
          .map(({ startMs }) => startMs);
        expect(placed.toSorted((x, y) => x - y)).toEqual(
          recorded.toSorted((x, y) => x - y),
        );
      }),
    );
  });
});

describe("the day line", () => {
  const MINUTE = 60_000;
  const recordedSegment = (
    startMinute: number,
    endMinute: number,
    drafted: boolean,
  ) => ({
    startMs: startMinute * MINUTE,
    endMs: endMinute * MINUTE,
    drafted,
  });
  const entry = (durationMinutes: number, billedMinutes: number) => ({
    id: `entry-${durationMinutes}-${billedMinutes}`,
    matterId: "a",
    matterName: "Matter a",
    matterReference: "A/1",
    narrative: "Reviewed the draft",
    durationMinutes,
    billedMinutes,
    splitFrom: null,
  });

  test("sets recorded time against the timesheet, counting overlapping outages once", () => {
    expect(
      dayLine({
        segments: [
          recordedSegment(0, 30, true),
          recordedSegment(40, 55, false),
        ],
        skippedMs: 5 * MINUTE,
        outages: [
          { startMs: 60 * MINUTE, endMs: 90 * MINUTE },
          { startMs: 80 * MINUTE, endMs: 100 * MINUTE },
          { startMs: 120 * MINUTE, endMs: 125 * MINUTE },
        ],
        dayEntries: { type: "ready", entries: [entry(30, 36), entry(12, 0)] },
      }),
    ).toEqual({
      recordedMs: 45 * MINUTE,
      unassignedMs: 15 * MINUTE,
      skippedMs: 5 * MINUTE,
      missingMs: 45 * MINUTE,
      timesheet: { type: "ready", enteredMinutes: 42, billedMinutes: 36 },
    });
  });

  test("leaves unknown what it could not read", () => {
    const line = dayLine({
      segments: [recordedSegment(0, 30, false)],
      skippedMs: 0,
      outages: null,
      dayEntries: { type: "failed" },
    });
    expect(line.missingMs).toBeNull();
    expect(line.timesheet).toEqual({ type: "failed" });
  });

  test("its parts never exceed what holds them", async () => {
    await assertProperty(
      "its parts never exceed what holds them",
      fc.property(
        fc.array(
          fc.record({
            start: fc.integer({ min: 0, max: 1400 }),
            length: fc.integer({ min: 1, max: 120 }),
            drafted: fc.boolean(),
          }),
          { maxLength: 20 },
        ),
        fc.array(
          fc.record({
            start: fc.integer({ min: 0, max: 1400 }),
            length: fc.integer({ min: 0, max: 200 }),
          }),
          { maxLength: 10 },
        ),
        fc.nat({ max: 3000 }),
        (segments, outages, skippedMinutes) => {
          const line = dayLine({
            segments: segments.map(({ start, length, drafted }) =>
              recordedSegment(start, start + length, drafted),
            ),
            skippedMs: skippedMinutes * MINUTE,
            outages: outages.map(({ start, length }) => ({
              startMs: start * MINUTE,
              endMs: (start + length) * MINUTE,
            })),
            dayEntries: { type: "loading" },
          });
          expect(line.unassignedMs).toBeLessThanOrEqual(line.recordedMs);
          expect(line.skippedMs).toBeLessThanOrEqual(line.unassignedMs);
          const first = Math.min(...outages.map(({ start }) => start));
          const last = Math.max(
            ...outages.map(({ start, length }) => start + length),
          );
          expect(line.missingMs).toBeLessThanOrEqual(
            outages.length === 0 ? 0 : (last - first) * MINUTE,
          );
          expect(line.missingMs).toBeLessThanOrEqual(
            outages.reduce((sum, { length }) => sum + length, 0) * MINUTE,
          );
        },
      ),
    );
  });
});
